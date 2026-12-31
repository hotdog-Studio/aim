// Tests for scripts/install-check.mjs, the Windows lane's install check (the installer the lane just made, run on the build agent's real desktop and judged): the facts it reads
// (the registry's text, the files, the processes, the drive script's result) and the judging of each one. The registry, the files, the processes and the AutoHotkey run are fakes;
// nothing here needs Windows, AutoHotkey or an installer. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { describe, it } from 'node:test';

import {
  AHK_OUTPUT_LIMIT,
  AHK_SCRIPT,
  DESKTOP_LINK_NAME,
  SHELL_FOLDERS_KEY,
  desktopLinkIn,
  shortcutProblems,
  zipListScript,
  zipMarkerOf,
  zipProblems,
  AUTOHOTKEY,
  ahkWords,
  APPROVED_KEY,
  STATE_FILE,
  writeAtomic,
  BOUNDS,
  CLEAN_MINUTES,
  CLEAN_WORST_SECONDS,
  PHASE_SECONDS,
  driveSeconds,
  realDeps,
  CAPTURE_NOTE,
  copyNamesFolder,
  installerEndWords,
  installersIn,
  uninstallerCopiesOfInstall,
  uninstallerCopiesOf,
  ENTRY_NAME,
  INSTALL_CHECK_MINUTES,
  MACHINE_UNINSTALL_KEYS,
  WORST_CASE_SECONDS,
  WATCH_END_SECONDS,
  healthProblems,
  webPortOf,
  mainAimsIn,
  oneAimProblems,
  updatedLineProblems,
  updaterRunProblems,
  processesIn,
  refusalProblems,
  runInstallCheck,
  DRIVES,
  DRIVE_LINE_KINDS,
  COMPONENTS_HEADING,
  FINISH_HEADING,
  RUN_KEY,
  UNINSTALL_KEY,
  aimUninstallEntries,
  laneProblems,
  runClean,
  createFs,
  createRegistry,
  pageWordsOf,
  runCommand,
  createWatch,
  dataFolderRemoval,
  descriptionLines,
  descriptionProblems,
  driveArgs,
  driveProblems,
  elevationScript,
  APP_LOGS,
  SHELL_LOG as APP_SHELL_LOG,
  LOG_LINE_CHARS,
  LOG_TAIL_BYTES,
  LOG_TAIL_LINES,
  logTailOf,
  lastUpdateWords,
  estimatedSizeProblems,
  finishProblems,
  leftoversBefore,
  parseDriveResult,
  parseElevation,
  parseRegQuery,
  perUserProblems,
  programFolderOf,
  dataFolderOf,
  recordProblems,
  recordBytes,
  startEntryProblems,
  startedProblems,
  staticsProblems,
  stateWords,
  toolFolderProblems,
  treeProblems,
  valueIn,
  watchWhile,
  WATCH_SECONDS,
  RESTART_WATCH_SECONDS,
  recordKeptProblems,
  installRanProblems,
  installerWindowProblems,
  keptChoicesProblems,
  silentUpdateDrive,
  startProgram,
  taskManagerOff,
  updaterInstallersIn,
  watchArgs,
  watchedPrograms,
} from './install-check.mjs';
import { RECORD_COMMENT } from './installer-components.mjs';

const ENV = { LOCALAPPDATA: String.raw`C:\Users\ci-agent\AppData\Local` };
const PROGRAM = String.raw`C:\Users\ci-agent\AppData\Local\Programs\AIM`;
const EXE = String.raw`C:\Users\ci-agent\AppData\Local\Programs\AIM\AIM.exe`;

describe('the folders the check looks at', () => {
  it('are %LOCALAPPDATA%\\Programs\\AIM (the program) and %LOCALAPPDATA%\\AIM (AIM\'s data)', () => {
    assert.equal(programFolderOf(ENV), PROGRAM);
    assert.equal(dataFolderOf(ENV), String.raw`C:\Users\ci-agent\AppData\Local\AIM`);
  });

  it('refuse to guess where without %LOCALAPPDATA%', () => {
    assert.throws(() => programFolderOf({}), /LOCALAPPDATA/);
    assert.throws(() => dataFolderOf({ LOCALAPPDATA: '' }), /LOCALAPPDATA/);
  });
});

const SAMPLE = [
  '',
  String.raw`HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run`,
  String.raw`    io.github.hotdog-studio.aim    REG_SZ    "C:\Users\ci-agent\AppData\Local\Programs\AIM\AIM.exe" --hidden`,
  '    One Drive    REG_SZ    C:\\Program Files\\OneDrive\\OneDrive.exe /background',
  '    (Default)    REG_SZ    ',
  '',
  String.raw`HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`,
  '    io.github.hotdog-studio.aim    REG_BINARY    020000000000000000000000',
  '',
  '',
].join('\r\n');

describe('the registry\'s text (reg query)', () => {
  it('is read as blocks of values: the key, then each value\'s name, type and data (names with a space, empty data, binary as hex)', () => {
    const blocks = parseRegQuery(SAMPLE);
    assert.equal(blocks.length, 2);
    assert.equal(valueIn(blocks, RUN_KEY, 'io.github.hotdog-studio.aim').data, `"${EXE}" --hidden`);
    assert.equal(valueIn(blocks, RUN_KEY, 'io.github.hotdog-studio.aim').type, 'REG_SZ');
    assert.equal(valueIn(blocks, RUN_KEY, 'One Drive').data, String.raw`C:\Program Files\OneDrive\OneDrive.exe /background`);
    assert.equal(valueIn(blocks, RUN_KEY, '(Default)').data, '');
    assert.deepEqual(valueIn(blocks, APPROVED_KEY, 'io.github.hotdog-studio.aim'), { name: 'io.github.hotdog-studio.aim', type: 'REG_BINARY', data: '020000000000000000000000' });
  });

  it('finds a key whatever its hive is called (HKEY_CURRENT_USER or HKCU) and however it is cased, and answers undefined for a value that is not there', () => {
    const blocks = parseRegQuery(SAMPLE);
    assert.ok(valueIn(blocks, RUN_KEY.toLowerCase(), 'IO.GITHUB.HOTDOG-STUDIO.AIM'));
    assert.equal(valueIn(blocks, RUN_KEY, 'nothing'), undefined);
    assert.equal(valueIn(blocks, String.raw`HKCU\Software\Other`, 'x'), undefined);
    assert.equal(valueIn(null, RUN_KEY, 'x'), undefined);
  });

  it('reads a listing of subkeys (names only, no values) as blocks without values, and an error or empty text as no blocks', () => {
    const blocks = parseRegQuery(`\r\n${UNINSTALL_KEY.replace('HKCU', 'HKEY_CURRENT_USER')}\r\n${UNINSTALL_KEY.replace('HKCU', 'HKEY_CURRENT_USER')}\\abc\r\n`);
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[1].values, []);
    assert.deepEqual(parseRegQuery('ERROR: The system was unable to find the specified registry key or value.\r\n'), []);
    assert.deepEqual(parseRegQuery(''), []);
  });
});

const uninstallBlocks = (...entries) =>
  parseRegQuery(
    entries
      .map(({ key, name, uninstall, location }) =>
        [
          `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}`,
          `    DisplayName    REG_SZ    ${name}`,
          ...(uninstall === undefined ? [] : [`    UninstallString    REG_SZ    ${uninstall}`]),
          ...(location === undefined ? [] : [`    InstallLocation    REG_SZ    ${location}`]),
          '',
        ].join('\r\n'),
      )
      .join('\r\n'),
  );

describe('which uninstall entries are AIM\'s', () => {
  it('is an entry named AIM (with or without a version) or one whose uninstall command or install location is the program folder; other programs\' entries are not', () => {
    const blocks = uninstallBlocks(
      { key: '183c12ea-0d9f-52f4-aca7-a38824698a3a', name: 'AIM 1.19.18', uninstall: `"${PROGRAM}\\Uninstall AIM.exe" /currentuser` },
      { key: 'named-alone', name: 'AIM' },
      { key: 'by-folder', name: 'Something', location: PROGRAM.toLowerCase() },
      { key: 'AIMP', name: 'AIMP 5' },
      { key: 'Other', name: 'Other thing', uninstall: String.raw`"C:\Other\unins000.exe"` },
    );
    const found = aimUninstallEntries(blocks, PROGRAM);
    assert.deepEqual(found.map((entry) => entry.keyName), ['183c12ea-0d9f-52f4-aca7-a38824698a3a', 'named-alone', 'by-folder']);
    assert.equal(found[0].values.DisplayName, 'AIM 1.19.18');
    assert.ok(found[0].key.startsWith('HKCU\\'));
  });

  it('answers no entry for no blocks', () => {
    assert.deepEqual(aimUninstallEntries([], PROGRAM), []);
    assert.deepEqual(aimUninstallEntries(null, PROGRAM), []);
  });
});

describe('the start entry (Start when I sign in)', () => {
  const on = { run: `"${EXE}" --hidden`, approved: '020000000000000000000000' };

  it('is right when on: the Run value is the quoted AIM.exe and --hidden, and the approval says enabled', () => {
    assert.deepEqual(startEntryProblems(on, EXE, 'on'), []);
    assert.deepEqual(startEntryProblems({ run: `"${EXE.toUpperCase()}" --hidden`, approved: '060000000000000000000000' }, EXE, 'on'), [], 'the path is compared as Windows does, an approval is enabled when its first byte is even');
  });

  it('is wrong when on and the Run value is missing, lacks --hidden, is not quoted or is another program', () => {
    assert.match(startEntryProblems({ ...on, run: undefined }, EXE, 'on').join('\n'), /Run value .* is not there/);
    assert.match(startEntryProblems({ ...on, run: `"${EXE}"` }, EXE, 'on').join('\n'), /is `"C:.*AIM\.exe"`, not `"C:.*AIM\.exe" --hidden`/);
    assert.match(startEntryProblems({ ...on, run: `${EXE} --hidden` }, EXE, 'on').join('\n'), /not `"C:/);
    assert.match(startEntryProblems({ ...on, run: String.raw`"C:\Other\AIM.exe" --hidden` }, EXE, 'on').join('\n'), /not `"C:/);
  });

  it('is wrong when on and the approval is missing or says disabled (first byte odd)', () => {
    assert.match(startEntryProblems({ ...on, approved: undefined }, EXE, 'on').join('\n'), /StartupApproved value .* is not there/);
    assert.match(startEntryProblems({ ...on, approved: '030000000000000000000000' }, EXE, 'on').join('\n'), /says disabled \(first byte 03\)/);
    assert.match(startEntryProblems({ ...on, approved: 'zz' }, EXE, 'on').join('\n'), /cannot be read/);
  });

  it('is right when off only if both values are gone, and each one that is left is named', () => {
    assert.deepEqual(startEntryProblems({ run: undefined, approved: undefined }, EXE, 'off'), []);
    const both = startEntryProblems(on, EXE, 'off').join('\n');
    assert.match(both, /Run value .* is still there/);
    assert.match(both, /StartupApproved value .* is still there/);
    assert.match(startEntryProblems({ run: undefined, approved: '020000000000000000000000' }, EXE, 'off').join('\n'), /StartupApproved value .* is still there/);
  });
});

describe('the record of the tools left out', () => {
  it('is exactly the comment line, then one tool per line, every line ended CRLF: ASCII, no byte order mark', () => {
    assert.equal(recordBytes(['dnglab']).toString('latin1'), `${RECORD_COMMENT}\r\ndnglab\r\n`);
    assert.equal(recordBytes([]).toString('latin1'), `${RECORD_COMMENT}\r\n`);
    assert.deepEqual(recordProblems(recordBytes(['dnglab']), ['dnglab']), []);
    assert.deepEqual(recordProblems(recordBytes([]), []), []);
    assert.deepEqual(recordProblems(recordBytes(['rclone', 'dnglab']), ['rclone', 'dnglab']), []);
  });

  it('names a missing file', () => {
    assert.match(recordProblems(undefined, ['dnglab']).join('\n'), /left-out-at-install\.txt is not there/);
  });

  it('names a byte order mark, a byte that is not ASCII and a line end that is not CRLF, and shows what it holds', () => {
    const good = recordBytes(['dnglab']);
    assert.match(recordProblems(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), good]), ['dnglab']).join('\n'), /byte order mark/);
    assert.match(recordProblems(Buffer.concat([good, Buffer.from([0xe9])]), ['dnglab']).join('\n'), /not ASCII/);
    const lf = recordProblems(Buffer.from(good.toString('latin1').replaceAll('\r\n', '\n'), 'latin1'), ['dnglab']).join('\n');
    assert.match(lf, /not CRLF/);
    assert.match(lf, /holds .*dnglab/);
  });

  it('names a wrong list: a tool that should not be there, one that is missing, a different order, an extra line, no final line end', () => {
    const rec = (text) => Buffer.from(text, 'latin1');
    assert.match(recordProblems(recordBytes(['dnglab', 'ffmpeg']), ['dnglab']).join('\n'), /holds/);
    assert.match(recordProblems(recordBytes([]), ['dnglab']).join('\n'), /holds/);
    assert.match(recordProblems(recordBytes(['dnglab', 'rclone']), ['rclone', 'dnglab']).join('\n'), /holds/);
    assert.match(recordProblems(rec(`${RECORD_COMMENT}\r\ndnglab\r\n\r\n`), ['dnglab']).join('\n'), /holds/);
    assert.match(recordProblems(rec(`${RECORD_COMMENT}\r\ndnglab`), ['dnglab']).join('\n'), /holds/);
  });
});

describe('the tools\' folders', () => {
  const ALL = ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin'];

  it('are all there but the ones left out', () => {
    assert.deepEqual(toolFolderProblems(['ffmpeg', 'rclone', 'restic', 'hugin'], ['dnglab'], ALL), []);
    assert.deepEqual(toolFolderProblems(ALL, [], ALL), []);
  });

  it('name a left-out tool whose folder is still there and a kept tool whose folder is gone', () => {
    assert.match(toolFolderProblems(ALL, ['dnglab'], ALL).join('\n'), /dnglab's folder is still there/);
    assert.match(toolFolderProblems(['ffmpeg', 'rclone', 'restic', 'dnglab'], [], ALL).join('\n'), /hugin's folder is not there/);
  });
});

describe('what an install is for: the signed-in user only', () => {
  const good = { userEntries: [{ keyName: 'g' }], machineEntries: [], consentSeen: false, elevation: { seen: true, elevated: false } };

  it('is right with one entry under the user, none under the machine, no UAC prompt and an installer that was not elevated', () => {
    assert.deepEqual(perUserProblems(good), []);
  });

  it('is wrong with no user entry, a machine entry, a UAC prompt (consent.exe) or an elevated installer', () => {
    assert.match(perUserProblems({ ...good, userEntries: [] }).join('\n'), /no uninstall entry under HKCU/);
    assert.match(perUserProblems({ ...good, machineEntries: [{ key: 'HKLM\\x' }] }).join('\n'), /under HKLM/);
    assert.match(perUserProblems({ ...good, consentSeen: true }).join('\n'), /consent\.exe/);
    assert.match(perUserProblems({ ...good, elevation: { seen: true, elevated: true } }).join('\n'), /was elevated/);
  });

  it('cannot call the installer unelevated when it was never seen or its token could not be read', () => {
    assert.match(perUserProblems({ ...good, elevation: { seen: false, elevated: null } }).join('\n'), /never seen/);
    assert.match(perUserProblems({ ...good, elevation: { seen: true, elevated: null } }).join('\n'), /could not be read/);
  });
});

describe('the installer process\'s elevation (a read of its token, by PowerShell)', () => {
  it('is asked for one integer pid and nothing else', () => {
    assert.match(elevationScript(1234), /\[AimElevation\]::Of\(1234\)/);
    for (const bad of [0, -1, 1.5, '12; calc', NaN, undefined]) assert.throws(() => elevationScript(bad), /pid/, String(bad));
  });

  it('is read from what the script prints: 1 elevated, 0 not, -1 unreadable', () => {
    assert.equal(parseElevation('1\r\n'), true);
    assert.equal(parseElevation('0\r\n'), false);
    assert.equal(parseElevation('-1\r\n'), null);
    assert.equal(parseElevation(''), null);
    assert.equal(parseElevation('Exception ...'), null);
  });
});

describe('the settings file after the first start', () => {
  it('says startAtSignIn is on, as the app read the entry the installer wrote before it started it', () => {
    assert.deepEqual(startedProblems('{"webPort":8000,"workerPort":8001,"startAtSignIn":true,"openOnCard":true,"network":false,"trayHintShown":false}'), []);
  });

  it('is wrong when it says off, has no such setting, cannot be parsed or is not there', () => {
    assert.match(startedProblems('{"startAtSignIn":false}').join('\n'), /"startAtSignIn": false/);
    assert.match(startedProblems('{}').join('\n'), /no "startAtSignIn"/);
    assert.match(startedProblems('{nope').join('\n'), /cannot be read/);
    assert.match(startedProblems(undefined).join('\n'), /desktop\.json is not there/);
  });
});

describe('what an earlier failed check left', () => {
  const none = { programFolderExists: false, userEntries: [], startEntry: { run: undefined, approved: undefined } };

  it('is nothing on a clean agent', () => {
    assert.deepEqual(leftoversBefore(none), []);
  });

  it('names the program folder, each user entry and each start-entry value that is there (so the log says what was removed)', () => {
    const found = leftoversBefore({ programFolderExists: true, userEntries: [{ key: 'HKCU\\x\\g', keyName: 'g' }], startEntry: { run: 'x', approved: '02' } });
    assert.equal(found.length, 4);
    assert.match(found.join('\n'), /program folder/);
    assert.match(found.join('\n'), /HKCU\\x\\g/);
    assert.match(found.join('\n'), /Run value/);
    assert.match(found.join('\n'), /StartupApproved value/);
  });
});

describe('what an earlier check left: the desktop shortcut', () => {
  const none = { programFolderExists: false, userEntries: [], startEntry: { run: undefined, approved: undefined } };

  it('is named when it is there, with its path, and not when it is not', () => {
    assert.deepEqual(leftoversBefore({ ...none, desktopLink: DESKTOP_LINK, desktopLinkExists: false }), []);
    assert.deepEqual(leftoversBefore({ ...none, desktopLink: DESKTOP_LINK, desktopLinkExists: true }), [`the desktop shortcut (${DESKTOP_LINK}) is there`]);
  });
});

describe('where the desktop shortcut is', () => {
  const PROFILE_ENV = { USERPROFILE: String.raw`C:\Users\ci-agent` };

  it('is AIM.lnk in the desktop folder the registry names (a folder that was moved), else in the profile\'s Desktop, else unknown', () => {
    const moved = [{ key: SHELL_FOLDERS_KEY, values: [{ name: 'Desktop', type: 'REG_SZ', data: String.raw`D:\Moved\Desktop` }] }];
    assert.equal(desktopLinkIn(moved, PROFILE_ENV), String.raw`D:\Moved\Desktop\AIM.lnk`);
    assert.equal(desktopLinkIn([], PROFILE_ENV), String.raw`C:\Users\ci-agent\Desktop\AIM.lnk`);
    assert.equal(desktopLinkIn([{ key: SHELL_FOLDERS_KEY, values: [{ name: 'Desktop', type: 'REG_SZ', data: '' }] }], PROFILE_ENV), String.raw`C:\Users\ci-agent\Desktop\AIM.lnk`, 'an empty value is no folder');
    assert.equal(desktopLinkIn([], {}), undefined);
    assert.equal(DESKTOP_LINK_NAME, 'AIM.lnk');
  });
});

describe('what is judged of the desktop shortcut', () => {
  const link = String.raw`C:\Users\x\Desktop\AIM.lnk`;

  it('is nothing when it is there and should be, or is not there and should not be', () => {
    assert.deepEqual(shortcutProblems(link, true, true), []);
    assert.deepEqual(shortcutProblems(link, false, false), []);
  });

  it('names a shortcut that is missing, one that is there when it should not be, and a desktop folder that is not known', () => {
    assert.match(shortcutProblems(link, false, true).join('\n'), /the desktop shortcut .*AIM\.lnk\)? is not there/);
    assert.match(shortcutProblems(link, true, false).join('\n'), /the desktop shortcut .*AIM\.lnk\)? is there/);
    assert.match(shortcutProblems(undefined, false, true).join('\n'), /desktop folder is not known/);
  });
});

const ZIP_UPDATE_ENTRY = 'resources/app-update.yml';

describe('what is judged of the zip', () => {
  const ids = ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin'];
  const all = [...ids.map((id) => zipMarkerOf(id)), ZIP_UPDATE_ENTRY];

  it('is nothing when the zip holds the marker of every optional tool and the updater\'s own file (a name with backslashes or other capitals is the same name)', () => {
    assert.deepEqual(zipProblems(all, ids, 'AIM.zip'), []);
    assert.deepEqual(zipProblems(all.map((name) => name.replaceAll('/', '\\').toUpperCase()), ids, 'AIM.zip'), []);
  });

  it('names each tool the zip lacks, and a zip that is not there', () => {
    assert.deepEqual(zipProblems(all.filter((name) => !name.includes('/hugin/') && !name.includes('/restic/')), ids, 'AIM.zip'), [
      'AIM.zip does not hold resources/aim/tools/win32-x64/restic/.aim-tool.json: the tool restic was left out of the zip',
      'AIM.zip does not hold resources/aim/tools/win32-x64/hugin/.aim-tool.json: the tool hugin was left out of the zip',
    ]);
    assert.deepEqual(zipProblems(null, ids, 'AIM.zip'), ['AIM.zip is not there']);
    assert.deepEqual(zipProblems(all.filter((name) => name !== ZIP_UPDATE_ENTRY), ids, 'AIM.zip'), ['AIM.zip does not hold resources/app-update.yml: the updater of a copy made from the zip has no feed to read']);
    assert.equal(zipMarkerOf('ffmpeg'), 'resources/aim/tools/win32-x64/ffmpeg/.aim-tool.json');
  });

  it('is listed by a script that opens the zip for reading and prints the names of the markers only (a quote in the path is doubled; nothing is extracted or run)', () => {
    const script = zipListScript(String.raw`C:\w\it's\AIM.zip`);
    assert.match(script, /OpenRead\('C:\\w\\it''s\\AIM\.zip'\)/);
    assert.match(script, /EndsWith\('\/\.aim-tool\.json'\)/);
    assert.match(script, /-eq 'resources\/app-update\.yml'/, 'the updater\'s file is listed too');
    assert.match(script, /\$zip\.Dispose\(\)/);
    assert.doesNotMatch(script, /Extract|Expand-Archive|Invoke-Expression|iex\b/i);
  });
});

describe('what the check removes of AIM\'s data folder', () => {
  it('is the whole folder when the check made it, and only the new entries when it was there before', () => {
    assert.deepEqual(dataFolderRemoval(null, ['desktop.json', 'logs']), { all: true, names: [] });
    assert.deepEqual(dataFolderRemoval(['config', 'old.txt'], ['config', 'desktop.json', 'logs', 'old.txt']), { all: false, names: ['desktop.json', 'logs'] });
    assert.deepEqual(dataFolderRemoval(['config'], ['config']), { all: false, names: [] });
  });

  it('is nothing when there is no folder after the check', () => {
    assert.deepEqual(dataFolderRemoval(null, null), { all: false, names: [] });
    assert.deepEqual(dataFolderRemoval(['a'], null), { all: false, names: [] });
  });

  it('compares names as Windows does, without case', () => {
    assert.deepEqual(dataFolderRemoval(['Config'], ['config', 'Logs']), { all: false, names: ['Logs'] });
  });
});

const REQUIRED = ['AIM', 'Node.js', 'ExifTool', 'Visual C++ Runtime'];
const OPTIONAL = [
  { id: 'ffmpeg', label: 'ffmpeg' },
  { id: 'rclone', label: 'rclone' },
  { id: 'restic', label: 'restic' },
  { id: 'dnglab', label: 'dnglab' },
  { id: 'hugin', label: 'Hugin' },
];
const SHORTCUT = { id: 'desktop', label: 'Desktop shortcut' };
const ALL_IDS_FOR_PURE = OPTIONAL.map((tool) => tool.id);
const EXPECTED = { required: REQUIRED, optional: OPTIONAL, shortcut: SHORTCUT };
/** The tree as the drive script reads it: a line per entry with the number of its state image (5 ticked and greyed, 2 ticked, 1 unticked): the required ones, the optional ones, the Desktop shortcut's. */
const treeOf = (unticked = []) => [...REQUIRED.map((text) => ({ text, image: 5 })), ...[...OPTIONAL, SHORTCUT].map(({ id, label }) => ({ text: label, image: unticked.includes(id) ? 1 : 2 }))].map((line, index) => ({ index, ...line }));

describe('the components page\'s lines', () => {
  it('are the four required ones (ticked and greyed), the five optional ones and the Desktop shortcut line, in this order with their words', () => {
    assert.deepEqual(treeProblems(treeOf(), EXPECTED, []), []);
    assert.deepEqual(treeProblems(treeOf(['dnglab']), EXPECTED, ['dnglab']), []);
    assert.deepEqual(treeProblems(treeOf(['desktop']), EXPECTED, ['desktop']), [], 'the Desktop shortcut line is unticked on a first install');
    assert.match(treeProblems(treeOf(['desktop']), EXPECTED, []).join('\n'), /'Desktop shortcut' is unticked, should be ticked/);
    assert.match(treeProblems(treeOf(), EXPECTED, ['desktop']).join('\n'), /'Desktop shortcut' is ticked, should be unticked/);
  });

  it('name a line that is missing, an extra line, a word that differs and an order that differs', () => {
    assert.match(treeProblems(treeOf().slice(0, 9), EXPECTED, []).join('\n'), /10 lines, the page shows 9/);
    assert.match(treeProblems([...treeOf(), { index: 10, text: 'extra', image: 2 }], EXPECTED, []).join('\n'), /10 lines, the page shows 11/);
    const renamed = treeOf().map((line) => (line.text === 'Hugin' ? { ...line, text: 'hugin' } : line));
    assert.match(treeProblems(renamed, EXPECTED, []).join('\n'), /line 9 reads 'hugin', not 'Hugin'/);
    const swapped = treeOf();
    [swapped[4], swapped[5]] = [{ ...swapped[5], index: 4 }, { ...swapped[4], index: 5 }];
    assert.match(treeProblems(swapped, EXPECTED, []).join('\n'), /line 5 reads 'rclone', not 'ffmpeg'/);
  });

  it('name a required line that can be unticked and an optional line in the wrong state, in words and with the image number', () => {
    const open = treeOf().map((line) => (line.index === 1 ? { ...line, image: 2 } : line));
    assert.match(treeProblems(open, EXPECTED, []).join('\n'), /'Node\.js' is ticked, not ticked and greyed \(state image 2\)/);
    assert.match(treeProblems(treeOf(['dnglab']), EXPECTED, []).join('\n'), /'dnglab' is unticked, should be ticked \(state image 1\)/);
    assert.match(treeProblems(treeOf(), EXPECTED, ['dnglab']).join('\n'), /'dnglab' is ticked, should be unticked \(state image 2\)/);
  });
});

describe('the words of a state image', () => {
  it('are the installer\'s five: unticked, ticked, partly, unticked and greyed, ticked and greyed', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map(stateWords), ['unticked', 'ticked', 'partly ticked', 'unticked and greyed', 'ticked and greyed']);
    assert.equal(stateWords(0), 'no box (state image 0)');
  });
});

describe('the description box', () => {
  const lines = (...texts) => texts.map((text, index) => ({ index, label: `line ${index}`, text, needed: 30, boxHeight: 60, boxWidth: 200, font: 'control' }));

  it('is right when every line shows some text', () => {
    assert.deepEqual(descriptionProblems(lines('a', 'b'), 2), []);
  });

  it('is wrong for an empty text, a text of spaces, or a line that was not read (the page has ten)', () => {
    assert.match(descriptionProblems(lines('a', ''), 2).join('\n'), /'line 1' shows no description/);
    assert.match(descriptionProblems(lines('a', '  \r\n'), 2).join('\n'), /'line 1' shows no description/);
    assert.match(descriptionProblems(lines('a'), 2).join('\n'), /1 of 2 lines/);
    assert.match(descriptionProblems([], 2).join('\n'), /description box was not found/);
  });
});

describe('the components page\'s and the Finish page\'s words', () => {
  it('are the headings the installer shows, among the page\'s texts', () => {
    assert.deepEqual(staticsProblems('components', [COMPONENTS_HEADING, 'x']), []);
    assert.deepEqual(staticsProblems('finish', ['Completing AIM Setup', 'AIM has been installed on your computer.']), []);
    assert.equal(FINISH_HEADING, 'Completing AIM Setup');
    assert.equal(COMPONENTS_HEADING, 'Choose what AIM installs');
  });

  it('name the heading that is missing', () => {
    assert.match(staticsProblems('components', ['other']).join('\n'), /Choose what AIM installs/);
    assert.match(staticsProblems('finish', []).join('\n'), /Completing AIM Setup/);
  });
});

describe('the Finish page\'s two boxes', () => {
  const boxes = (run, signin) => [
    { text: 'Run AIM', checked: run },
    { text: 'Start when I sign in', checked: signin },
  ];

  it('are read by their words and judged against what the page should show', () => {
    assert.deepEqual(finishProblems(boxes(true, false), { run: true, signin: false }), []);
    assert.deepEqual(finishProblems(boxes(true, true), { run: true, signin: true }), []);
  });

  it('name a box in the wrong state, a box that is missing and one that is there twice', () => {
    assert.match(finishProblems(boxes(false, false), { run: true, signin: false }).join('\n'), /'Run AIM' is unticked, should be ticked/);
    assert.match(finishProblems(boxes(true, true), { run: true, signin: false }).join('\n'), /'Start when I sign in' is ticked, should be unticked/);
    assert.match(finishProblems([{ text: 'Run AIM', checked: true }], { run: true, signin: false }).join('\n'), /'Start when I sign in' is not on the page/);
    assert.match(finishProblems([...boxes(true, false), { text: 'Run AIM', checked: true }], { run: true, signin: false }).join('\n'), /'Run AIM' is on the page 2 times/);
  });
});

describe('the estimated size the uninstall entry states', () => {
  const MB = 1024 * 1024;

  it('is right within five percent of the program folder\'s bytes (EstimatedSize is in kilobytes, REG_DWORD as hex)', () => {
    assert.deepEqual(estimatedSizeProblems({ type: 'REG_DWORD', data: `0x${(1_000_000).toString(16)}` }, 1_000_000 * 1024), []);
    assert.deepEqual(estimatedSizeProblems({ type: 'REG_DWORD', data: `0x${(1_049_000).toString(16)}` }, 1_000_000 * 1024), []);
    assert.deepEqual(estimatedSizeProblems({ type: 'REG_DWORD', data: `0x${(951_000).toString(16)}` }, 1_000_000 * 1024), []);
  });

  it('is wrong beyond five percent, and says both figures in megabytes', () => {
    const text = estimatedSizeProblems({ type: 'REG_DWORD', data: `0x${(1_100_000).toString(16)}` }, 1_000_000 * 1024).join('\n');
    assert.match(text, /EstimatedSize says 1074\.2 MB/);
    assert.match(text, /folder holds 976\.6 MB/);
    assert.match(text, /more than 5 percent/);
    assert.equal(MB, 1_048_576);
  });

  it('is wrong when it is not there, not a number, or the folder is empty', () => {
    assert.match(estimatedSizeProblems(undefined, 5 * MB).join('\n'), /no EstimatedSize/);
    assert.match(estimatedSizeProblems({ type: 'REG_SZ', data: 'big' }, 5 * MB).join('\n'), /cannot be read/);
    assert.match(estimatedSizeProblems({ type: 'REG_DWORD', data: '0x10' }, 0).join('\n'), /holds no bytes/);
  });
});

// ── the drive: the AutoHotkey script's result, the plan it is given, and what is judged of it ─────────────────────────────────────────────────────────────────────────────────────

/** A result file as scripts/install-check.ahk writes it: a kind, then tab-separated fields, a line each. */
const resultText = (...lines) => `${lines.map((line) => (Array.isArray(line) ? line.join('\t') : line)).join('\n')}\n`;

/** The result of a driven new install that went right, as a list of lines (a test changes what it needs). */
function goodNewLines({ treeAfter = ['dnglab'], treeBefore = ['desktop'] } = {}) {
  const tree = (phase, unticked) => treeOf(unticked).map((line) => ['tree', phase, line.index, line.image, line.text]);
  return [
    ['started', 4242],
    ['page', 'components', 'AIM Setup: Installation Options'],
    ['static', 'components', COMPONENTS_HEADING],
    ['button', 'components', 1, '&Install', 1],
    ...tree('before', treeBefore),
    ...[...REQUIRED, ...OPTIONAL.map((line) => line.label), SHORTCUT.label].map((label, index) => ['desc', index, 40, 80, 220, 'control', `about ${label}`]),
    ['how', 'click', 10],
    ...tree('after', treeAfter),
    ['pressed', 'components', 1, '&Install'],
    ['page', 'finish', 'AIM Setup: Completed'],
    ['static', 'finish', FINISH_HEADING],
    ['box', 'before', 'Run AIM', 1],
    ['box', 'before', 'Start when I sign in', 0],
    ['box', 'after', 'Run AIM', 1],
    ['box', 'after', 'Start when I sign in', 1],
    ['pressed', 'finish', 1, '&Finish'],
    ['closed', 1.5],
  ];
}

describe('the drive script\'s result', () => {
  it('is read line by line: the pages, their texts, the tree before and after, the descriptions, the boxes, the buttons and when the window closed', () => {
    const result = parseDriveResult(resultText(...goodNewLines()));
    assert.equal(result.pid, 4242);
    assert.deepEqual(result.pages, [{ name: 'components', title: 'AIM Setup: Installation Options' }, { name: 'finish', title: 'AIM Setup: Completed' }]);
    assert.deepEqual(result.statics, { components: [COMPONENTS_HEADING], finish: [FINISH_HEADING] });
    assert.equal(result.tree.before.length, 10);
    assert.deepEqual(result.tree.before[3], { index: 3, image: 5, text: 'Visual C++ Runtime' });
    assert.deepEqual(result.tree.after[7], { index: 7, image: 1, text: 'dnglab' });
    assert.deepEqual(result.tree.before[9], { index: 9, image: 1, text: 'Desktop shortcut' });
    assert.deepEqual(result.descriptions[0], { index: 0, needed: 40, boxHeight: 80, boxWidth: 220, font: 'control', text: `about ${REQUIRED[0]}` });
    assert.deepEqual(result.boxes.before, [{ text: 'Run AIM', checked: true }, { text: 'Start when I sign in', checked: false }]);
    assert.deepEqual(result.boxes.after.map((box) => box.checked), [true, true]);
    assert.deepEqual(result.buttons, [{ page: 'components', id: 1, text: '&Install', enabled: true }]);
    assert.equal(result.closed, 1.5);
    assert.deepEqual(result.how, [{ how: 'click', detail: '10' }]);
    assert.equal(result.error, undefined);
  });

  it('keeps the error and the dump of a drive that stopped (the open window\'s title, and every control\'s text and state)', () => {
    const result = parseDriveResult(resultText(['started', 7], ['error', 'the installer\'s finish page did not appear within 1010 seconds (the window showed: AIM Setup: Installing; the installer\'s process (pid 9000) still runs) (WaitForPage)'], ['dump', 'window', 99, '#32770', 'AIM Setup: Installing'], ['dump', 'control', 'Button', 'Cancel', 'checked=', 'enabled=1']));
    assert.match(result.error, /within 1010 seconds/);
    assert.deepEqual(result.dump, ['window\t99\t#32770\tAIM Setup: Installing', 'control\tButton\tCancel\tchecked=\tenabled=1']);
  });

  it('keeps a text with a tab in it whole (the last field takes the rest of the line) and ignores lines it does not know, blank lines and a missing final line end', () => {
    const result = parseDriveResult('page\tcomponents\ttitle\twith a tab\nunknown\tx\n\nstatic\tfinish\ta\tb');
    assert.equal(result.pages[0].title, 'title\twith a tab');
    assert.deepEqual(result.statics.finish, ['a\tb']);
  });

  it('is empty for an empty file (the script never ran far enough to write)', () => {
    const result = parseDriveResult('');
    assert.equal(result.pid, undefined);
    assert.deepEqual(result.tree, { before: [], after: [] });
    assert.deepEqual(result.descriptions, []);
  });
});

describe('the plans of the two drives', () => {
  it('say what each one does: the new install finds the Desktop shortcut unticked and ticks it, unticks dnglab and ticks Start when I sign in; the upgrade finds the shortcut ticked and keeps it, ticks dnglab and unticks both boxes', () => {
    assert.deepEqual(DRIVES.new, {
      kind: 'new',
      treeBefore: ['desktop'],
      changes: [
        { id: 'dnglab', line: 'dnglab', ticked: false },
        { id: 'desktop', line: 'Desktop shortcut', ticked: true },
      ],
      treeAfter: ['dnglab'],
      finishBefore: { run: true, signin: false },
      finishAfter: { run: true, signin: true },
      leftOut: ['dnglab'],
      shortcut: true,
      startEntry: 'on',
      aimRuns: true,
    });
    assert.deepEqual(DRIVES.upgrade, {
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
    });
  });

  it('become the script\'s arguments: its mode, files and waits, the line to change and the two boxes', () => {
    const waits = { pageWait: 120, installWait: 900 };
    assert.deepEqual(driveArgs(DRIVES.new, { installer: String.raw`C:\w\AIM-1.19.18-win-x64-setup.exe`, resultFile: String.raw`C:\w\drive.txt`, ...waits }), [
      String.raw`installer=C:\w\AIM-1.19.18-win-x64-setup.exe`,
      'exe=AIM-1.19.18-win-x64-setup.exe',
      String.raw`result=C:\w\drive.txt`,
      'pageWait=120',
      'installWait=900',
      'untick=dnglab',
      'tick=Desktop shortcut',
      'run=on',
      'signin=on',
    ]);
    const upgrade = driveArgs(DRIVES.upgrade, { installer: String.raw`C:\w\x.exe`, resultFile: String.raw`C:\w\d.txt`, ...waits });
    assert.deepEqual(upgrade.slice(5), ['tick=dnglab', 'run=off', 'signin=off'], 'the shortcut line is left as the page opened it: ticked');
  });
});

describe('what is judged of a drive', () => {
  it('is nothing for a drive that went right', () => {
    assert.deepEqual(driveProblems(parseDriveResult(resultText(...goodNewLines())), DRIVES.new, EXPECTED), []);
  });

  it('is the error when the script stopped, with the open window\'s dump to read', () => {
    const result = parseDriveResult(resultText(['error', 'the installer window did not close'], ['dump', 'window', 1, '#32770', 'AIM Setup: Completed']));
    const problems = driveProblems(result, DRIVES.new, EXPECTED);
    assert.match(problems.join('\n'), /the drive script stopped: the installer window did not close/);
  });

  it('names a tree that does not start as it should (an upgrade must open with dnglab unticked), one that was not changed, and a page without its heading', () => {
    const lines = goodNewLines({ treeAfter: [] });
    const problems = driveProblems(parseDriveResult(resultText(...lines)), DRIVES.new, EXPECTED).join('\n');
    assert.match(problems, /after the click: 'dnglab' is ticked, should be unticked/);
    assert.match(driveProblems(parseDriveResult(resultText(...goodNewLines())), DRIVES.upgrade, EXPECTED).join('\n'), /before the click: 'dnglab' is ticked, should be unticked/);
    assert.match(driveProblems(parseDriveResult(resultText(...goodNewLines({ treeBefore: [] }))), DRIVES.new, EXPECTED).join('\n'), /before the click: 'Desktop shortcut' is ticked, should be unticked/, 'a first install opens with the Desktop shortcut line unticked');
    assert.match(driveProblems(parseDriveResult(resultText(...goodNewLines({ treeAfter: ['dnglab', 'desktop'] }))), DRIVES.new, EXPECTED).join('\n'), /after the click: 'Desktop shortcut' is unticked, should be ticked/, 'ticking the line must have taken');
    const noHeading = goodNewLines().filter((line) => line[0] !== 'static' || line[1] !== 'finish');
    assert.match(driveProblems(parseDriveResult(resultText(...noHeading)), DRIVES.new, EXPECTED).join('\n'), /finish page does not show its heading/);
  });

  it('names a Finish page whose boxes start or end wrong', () => {
    const lines = goodNewLines().map((line) => (line[0] === 'box' && line[1] === 'before' && line[2] === 'Start when I sign in' ? ['box', 'before', line[2], 1] : line));
    assert.match(driveProblems(parseDriveResult(resultText(...lines)), DRIVES.new, EXPECTED).join('\n'), /on the Finish page before the click: 'Start when I sign in' is ticked, should be unticked/);
    const after = goodNewLines().map((line) => (line[0] === 'box' && line[1] === 'after' && line[2] === 'Run AIM' ? ['box', 'after', line[2], 0] : line));
    assert.match(driveProblems(parseDriveResult(resultText(...after)), DRIVES.new, EXPECTED).join('\n'), /on the Finish page after the click: 'Run AIM' is unticked, should be ticked/);
  });

  it('names an empty description, and a description box that was never found', () => {
    const empty = goodNewLines().map((line) => (line[0] === 'desc' && line[1] === 4 ? ['desc', 4, 0, 80, 220, 'control', ''] : line));
    assert.match(driveProblems(parseDriveResult(resultText(...empty)), DRIVES.new, EXPECTED).join('\n'), /'ffmpeg' shows no description/);
    const none = goodNewLines().filter((line) => line[0] !== 'desc');
    assert.match(driveProblems(parseDriveResult(resultText(...none)), DRIVES.new, EXPECTED).join('\n'), /description box was not found/);
  });

  it('names an installer window that did not close after Finish', () => {
    const open = goodNewLines().filter((line) => line[0] !== 'closed');
    assert.match(driveProblems(parseDriveResult(resultText(...open)), DRIVES.new, EXPECTED).join('\n'), /window did not close/);
  });
});

describe('the description box, as the page printed it', () => {
  it('is printed line by line with its size and whether the text fits, for the log', () => {
    const lines = descriptionLines([
      { index: 0, needed: 40, boxHeight: 80, boxWidth: 220, font: 'control', text: 'about it' },
      { index: 1, needed: 120, boxHeight: 80, boxWidth: 220, font: 'default', text: 'a long one' },
      { index: 2, needed: -1, boxHeight: 80, boxWidth: 220, font: 'none', text: 'unmeasured' },
    ], ['one', 'two', 'three']);
    assert.deepEqual(lines, [
      "description of 'one': box 220x80 px, the text needs 40 px (fits, measured with the control's font): about it",
      "description of 'two': box 220x80 px, the text needs 120 px (DOES NOT FIT, measured with the default GUI font): a long one",
      "description of 'three': box 220x80 px, the text could not be measured: unmeasured",
    ]);
  });
});

describe('the watch over a run (consent.exe, the installer\'s elevation)', () => {
  const INSTALLER = String.raw`C:\w\dist\desktop\AIM-1.19.18-win-x64-setup.exe`;

  it('sees consent.exe and reads the installer\'s token once, when its process is first seen', async () => {
    const lists = [[{ pid: 1, name: 'node.exe', path: 'x' }], [{ pid: 9, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER.toUpperCase() }], [{ pid: 9, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER }, { pid: 3, name: 'consent.exe', path: null }]];
    const read = [];
    const watch = createWatch({ listProcesses: async () => lists.shift() ?? [], elevationOf: async (pid) => (read.push(pid), false), installerPath: INSTALLER });
    for (let i = 0; i < 3; i += 1) await watch.sample(); // NOSONAR S9382: the samples are one after another, as in the run
    assert.deepEqual(watch.facts(), { consentSeen: true, elevation: { seen: true, elevated: false } });
    assert.deepEqual(read, [9]);
  });

  it('says elevated when any read says so, and not seen when the installer never ran while it looked', async () => {
    const watch = createWatch({ listProcesses: async () => [{ pid: 9, name: 'x.exe', path: INSTALLER }], elevationOf: async () => true, installerPath: INSTALLER });
    await watch.sample();
    assert.deepEqual(watch.facts().elevation, { seen: true, elevated: true });
    const idle = createWatch({ listProcesses: async () => [], elevationOf: async () => false, installerPath: INSTALLER });
    await idle.sample();
    assert.deepEqual(idle.facts(), { consentSeen: false, elevation: { seen: false, elevated: null } });
  });

  it('finds the installer by its file name when the system will not say a process program (a path of null)', async () => {
    const read = [];
    const watch = createWatch({ listProcesses: async () => [{ pid: 12, name: 'AIM-1.19.18-win-x64-setup.exe', path: null }, { pid: 13, name: 'other.exe', path: null }], elevationOf: async (pid) => (read.push(pid), false), installerPath: INSTALLER });
    await watch.sample();
    assert.deepEqual(read, [12]);
    assert.deepEqual(watch.facts().elevation, { seen: true, elevated: false });
  });

  it('is unreadable (null) when the token could not be read, and keeps going when a list or a read fails', async () => {
    let calls = 0;
    const watch = createWatch({
      listProcesses: async () => {
        calls += 1;
        if (calls === 1) throw new Error('powershell failed');
        return [{ pid: 9, name: 'x.exe', path: INSTALLER }];
      },
      elevationOf: async () => null,
      installerPath: INSTALLER,
    });
    await watch.sample();
    await watch.sample();
    assert.deepEqual(watch.facts().elevation, { seen: true, elevated: null });
    assert.match(watch.facts().notes?.join('\n') ?? '', /powershell failed/);
  });

  it('samples until the task ends, then answers what the task answered (or throws what it threw)', async () => {
    let sampled = 0;
    let release;
    const task = new Promise((resolve) => {
      release = resolve;
    });
    const value = await watchWhile(task, {
      sample: async () => {
        sampled += 1;
        if (sampled === 3) release('done');
      },
      sleep: async () => undefined,
      intervalMs: 1,
    });
    assert.equal(value, 'done');
    assert.equal(sampled, 3);
    await assert.rejects(watchWhile(Promise.reject(new Error('boom')), { sample: async () => undefined, sleep: () => new Promise(() => undefined), intervalMs: 1 }), /boom/);
  });
});

describe('the drive script itself (scripts/install-check.ahk; it cannot run here, so what is pinned is its shape)', () => {
  const script = readFileSync(path.join(import.meta.dirname, 'install-check.ahk'), 'utf8');

  it('is AutoHotkey v2, shows no dialog of its own and starts nothing but the installer', () => {
    assert.match(script, /^#Requires AutoHotkey v2\.0$/m);
    assert.ok(!/MsgBox|InputBox|FileSelect|DirSelect|ToolTip|TrayTip/.test(script), 'a script on the shared desktop shows nothing of its own');
    assert.deepEqual([...script.matchAll(/\bRun\(/g)].length, 1, 'the one Run is the installer\'s');
    assert.ok(!/RunWait|RunAs|Download|ComObject|WinKill|ProcessClose|ProcessWaitClose|Shutdown|WinHide|(?<![A-Za-z])Send\(/.test(script), 'it does not end processes, hide windows, send keys to the desktop or reach the network');
  });

  it('writes every kind of line the parser reads, and only those', () => {
    const written = new Set([...script.matchAll(/Out\("([a-z]+)`t/g)].map((m) => m[1]));
    assert.deepEqual([...written].toSorted(), [...DRIVE_LINE_KINDS].toSorted());
  });

  it('has a watch mode that writes each window of the named programs once (its program, class and title), starts by saying it runs, and ends when the stop file is there or its bound has passed, without ending, hiding or pressing anything', () => {
    const body = script.slice(script.indexOf('\nWatch() {'), script.indexOf('\n; ---- windows and controls'));
    assert.ok(body.length > 100, 'the script has a Watch function');
    assert.match(body, /Out\("watching`t" ExeName\)/);
    assert.match(body, /WinGetList\("ahk_exe " name\)/);
    assert.match(body, /Out\("shown`t" name "`t" WinGetClass\("ahk_id " hwnd\) "`t" Flat\(WinGetTitle\("ahk_id " hwnd\)\)\)/);
    assert.match(body, /FileExist\(stopFile\)/);
    assert.match(body, /A_TickCount < limit/);
    assert.match(body, /how := "stopped"/, 'ended by the stop file');
    assert.match(body, /how := "limit"/, 'ended by its own bound');
    assert.match(body, /Out\("unwatched`t" how "`t"/, 'the last line says which of the two ended it');
    assert.match(script, /else if \(mode = "watch"\)\s+Watch\(\)/);
    assert.ok(script.includes('DetectHiddenWindows false'), 'a window that is hidden is not a window that showed');
  });

  it('knows the installer\'s words by their one place: the two boxes, the tree\'s and the bar\'s class and the components heading, and no page\'s title', () => {
    for (const word of ['Run AIM', 'Start when I sign in', 'SysTreeView32', 'msctls_progress32', 'Choose what AIM installs']) assert.ok(script.includes(`"${word}"`), word);
    assert.ok(script.includes('mode'), 'a mode to close the installer\'s windows');
    assert.ok(!script.includes('"Installation Options"') && !script.includes('"Completed"'), 'the title is "AIM Setup " on every page: no sub-caption is looked for');
    assert.ok(!/InStr\(WinGetTitle/.test(script), 'no page is told by its title');
  });
  it('reads the text of the tree\'s lines through the installer\'s own process (the 32 bit layout of an NSIS installer) and their state by a message that carries no pointer', () => {
    for (const message of ['0x110A', '0x113E', '0x110B', '0x1127']) assert.ok(script.includes(message), `TVM ${message}`);
    assert.ok(script.includes('IsWow64Process'), 'the layout follows the installer\'s bitness');
    assert.ok(!script.includes('0x1104'), 'no rectangle of a line is read: a box is not clicked');
    assert.match(script, /SendMessage\(0x1127, h, 0xF000, tree\)/, 'the state of a line: TVM_GETITEMSTATE with the state image mask, no memory of the installer\'s');
  });

  it('passes a variable reference wherever a call takes a pointer to a value (a literal there is a TypeError in v2), and reads no v1 idiom', () => {
    const typed = [...script.matchAll(/"[A-Za-z]+\*", (\S+)/g)].map((m) => m[1]);
    assert.ok(typed.length > 0, 'the script has such a call');
    for (const argument of typed) assert.ok(argument.startsWith('&'), `a Type* argument is a VarRef, not ${argument}`);
    assert.ok(!/"UPtr\*", 0/.test(script), 'the bytes-transferred argument of a process-memory call is a plain pointer, 0');
    assert.match(script, /"WriteProcessMemory"[^\n]*"Ptr", 0\)/);
    assert.match(script, /"ReadProcessMemory"[^\n]*"Ptr", 0\)/);
    const v1 = ['Loop,', 'If ', 'IfEqual', 'StringReplace', 'SendInput,', 'Gosub'];
    const trimmed = script.split('\n').map((line) => line.trimStart());
    assert.ok(!trimmed.some((line) => v1.some((start) => line.startsWith(start))), 'no v1 command syntax');
  });

  it('tells each page by the controls it holds, in this order: the Finish page (both boxes), the components page (the tree and the heading), the progress page (the bar), else none; a window it cannot read is "unreadable", not no page', () => {
    const body = script.slice(script.indexOf('PageOf(win) {'), script.indexOf('\nMainWindow('));
    const finish = body.indexOf('return "finish"');
    const components = body.indexOf('return "components"');
    const progress = body.indexOf('return "progress"');
    assert.ok(finish > 0 && finish < components && components < progress, 'the order of the answers');
    assert.match(body, /if \(hasRun && hasSign\)\s+return "finish"/);
    assert.match(body, /if \(hasTree && hasHeading\)\s+return "components"/);
    assert.match(body, /if \(hasBar\)\s+return "progress"/);
    assert.match(body, /\} catch \{\s+return "unreadable"/, 'a read that fails is not an unknown page');
  });
  it('finds the installer\'s window by the installer\'s own process and no other (never by the program\'s name: a second installer of the same name is not this one), and waits for each page with a bound the driver gives', () => {
    assert.match(script, /WinGetList\("ahk_pid " pid " ahk_class #32770"\)/);
    assert.ok(!script.includes('"ahk_exe " ExeName " ahk_class #32770"'), 'no window of another process of the same program is ever returned');
    assert.match(script, /kind := PageOf\(hwnd\)\s+if \(kind != "" && kind != "unreadable"\)\s+return hwnd/);
    assert.match(script, /WaitForPage\(pid, "components", Number\(Opts\["pageWait"\]\)\)/);
    assert.match(script, /WaitForPage\(pid, "finish", Number\(Opts\["installWait"\]\)\)/);
    assert.match(script, /throw Error\("the installer's " want " page did not appear within " secs " seconds \(the window showed: " last "; " ProcessWords\(pid, goneAt\) "\)"\)/, 'a timeout says what the window showed and whether the installer\'s process still runs');
    assert.match(script, /else if \(kind = "unreadable"\)\s+last := "a window whose controls could not be read/, 'a read error is told from an unknown page');
  });
  it('goes on past what is not needed to go on safely (it writes a problem line), and stops, with the windows dumped, where it cannot', () => {
    for (const label of ['the components tree reads no line', 'the description box', 'the installer\'s memory could not be used to read the tree\'s text', 'the box of the line', 'the box \'Run AIM\'', 'the box \'Start when I sign in\'', 'the components page was not recognised']) assert.ok(script.includes(`Fail("${label}`), label);
    assert.match(script, /Fail\("the Finish page was not reached", err3\)\s+throw err3/, 'no Finish page: nothing is safe to go on with');
    assert.ok(script.includes('Fail(label, err) {') && script.includes('Out("problem`t" label') && script.includes('DumpOnce()'), 'a recorded problem writes its line and dumps the windows once');
  });

  it('presses button 1 of a window it did not recognise only when it says Install or the window holds the tree, and otherwise stops with the window dumped (a message box, the install-mode page)', () => {
    assert.match(script, /Fail\("the components page was not recognised", err2\)\s+win := MainWindow\(pid\)\s+if \(!win \|\| !CanInstall\(win\)\) \{[\s\S]*?DumpNow\(\)\s+throw err2\s+\}\s+\}\s+Press\(win, 1, "components"\)/);
    const body = script.slice(script.indexOf('CanInstall(win) {'), script.indexOf('\n}\n', script.indexOf('CanInstall(win) {')));
    assert.ok(body.includes('ControlGetText(btn) = "&Install"') && body.includes('FindCtl(win, "SysTreeView32", "") != 0'));
    assert.match(body, /\} catch \{\s+return false/, 'a window that cannot be read is not pressed');
  });

  it('presses a button by the button\'s own command, posted to the installer\'s dialog, and never by a posted mouse click: a click can be lost before the button sends that command', () => {
    const start = script.indexOf('Press(win, id, page) {');
    const steps = script.slice(start, script.indexOf('\n}\n', start)).split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith(';'));
    assert.deepEqual(steps, [
      'Press(win, id, page) {',
      'btn := DllCall("GetDlgItem", "Ptr", win, "Int", id, "Ptr")',
      'if (!btn)',
      'throw Error("there is no button with the id " id " on the " page " page")',
      'Out("pressed`t" page "`t" id "`t" Flat(ControlGetText(btn)))',
      'PostMessage(0x0111, id, btn, win)',
    ], 'the button is found by its id, the press is written, then WM_COMMAND with the id and the button goes to the dialog: posted, so a leave function that holds the window does not hold the script');
    assert.ok(script.includes('Press(win, 1, "components")') && script.includes('Press(finish, 1, "finish")'), 'both presses of a drive go this way');
    assert.deepEqual([...script.matchAll(/^[ \t]*(ControlClick\([^\n]*)$/gm)].map((match) => match[1]), ['ControlClick(h)'], 'the one posted click left is a box\'s');
    assert.match(script, /ControlClick\(h\)\s+if \(WaitBox\(h, want, 1500\)\)\s+return\s+ControlSetChecked\(want, h\)\s+if \(WaitBox\(h, want, 1500\)\)\s+return\s+throw Error\(/, 'and a box is looked at after its click and has a second way');
  });

  it('stops, with a fresh dump of the window, when the installer does not close after Finish: nothing else may be pressed and no second installer may start beside it', () => {
    const at = script.indexOf('if (!WinWaitClose("ahk_id " finish, , 90)) {');
    assert.ok(at > 0, 'the wait for the close');
    const steps = script.slice(at, script.indexOf('Out("closed', at)).split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith(';'));
    assert.deepEqual(steps, ['if (!WinWaitClose("ahk_id " finish, , 90)) {', 'DumpNow()', 'throw Error("the installer window did not close within 90 seconds of Finish")', '}', 'closedProc := ProcessExist(pid) ? 1 : 0'], 'then, at once, the one fact the driver needs of the installer\'s process: does it still exist');
    assert.match(script, /Out\("closed`t" Round\(\(A_TickCount - started\) \/ 1000, 1\)\)\s+Out\("closedproc`t" closedProc\)/);
    assert.ok(!script.includes('Out("problem`tthe installer window did not close'), 'it is no longer a soft problem');
  });

  it('writes the tree control\'s handle before it waits for lines, takes each last error right after its call, and gives the Fail line and its dump a try of their own', () => {
    assert.ok(script.indexOf('treeinfo`thandle') > 0 && script.indexOf('treeinfo`thandle') < script.indexOf('WaitLines(tree, 10)'), 'the handle is written first');
    assert.match(script, /"Ptr"\)\s+openError := A_LastError\s+Out\(/);
    assert.match(script, /"Ptr"\)\s+allocError := A_LastError\s+Out\(/);
    assert.ok(!/throw Error\([^\n]*A_LastError/.test(script), 'a thrown message uses the value taken right after the call');
    const fail = script.slice(script.indexOf('Fail(label, err) {'), script.indexOf('\n}\n', script.indexOf('Fail(label, err) {'))).split('\n').map((line) => line.trim());
    assert.deepEqual([fail[0], fail[1], fail[3], fail[4], fail[5], fail[6]], ['Fail(label, err) {', 'try {', '}', 'try {', 'DumpOnce()', '}'], 'the line and the dump each in a try of their own');
    assert.ok(fail[2].startsWith('Out("problem`t" label'));
  });
  it('prints the tree\'s raw facts before it uses the tree: the count, each line\'s handle, state and whether its text was read, and why a read gave nothing', () => {
    assert.ok(script.includes('0x1105'), 'TVM_GETCOUNT');
    for (const fact of ['treeinfo`tcount', 'treeinfo`titem', 'treeinfo`topen', 'treeinfo`tbitness', 'treeinfo`talloc', 'treeinfo`tmismatch']) assert.ok(script.includes(fact), fact);
    assert.match(script, /OpenProcess\(pid " pid "\) gave/);
    assert.match(script, /VirtualAllocEx gave/);
    assert.match(script, /ok: \(wrote && did\), err: err/, 'the memory calls\' own answers and the last error are kept');
    assert.match(script, /"NOT read"/);
    assert.ok(script.indexOf('ReadTree(tree, store, "before")') < script.indexOf('Descriptions(win, tree, items)'), 'the facts come before the tree is used');
  });
  it('flips a line\'s box by the keyboard only, once, then reads its state again before anything else is sent: no click on the tree', () => {
    assert.ok(!/ControlClick\(tree/.test(script), 'the tree is never clicked (the installer hit-tests a click by the real cursor)');
    assert.match(script, /SendMessage\(0x110B, 9, item\.h, tree\)\s+Sleep\(150\)\s+PostMessage\(0x100, 0x20, 0x00390001, tree\)\s+PostMessage\(0x101, 0x20, 0xC0390001, tree\)/, 'select, then the space bar down and up');
    assert.match(script, /WaitState\(tree, item\.h, wanted, 1000\)/, 'the state is polled for a second after the toggle');
    assert.ok(script.indexOf('TreeState(tree, item.h) = wanted', script.indexOf('WaitState(tree, item.h, wanted, 1000)') + 10) < script.indexOf('PostMessage(0x102'), 'the state is read again before the one fallback (the character)');
  });

  it('can dump the installer\'s and AIM\'s windows on request (mode=dump), for a failure that is not the drive\'s own', () => {
    assert.match(script, /"dump"/);
    assert.match(script, /StrSplit\(ExeName, ","\)/);
  });

  it('writes a window of the installer\'s process that no page knows the first time it sees one: once for each window, at most five in a drive, whatever the wait ends in', () => {
    const wait = script.slice(script.indexOf('WaitForPage(pid, want, secs) {'), script.indexOf('\nProcessWords('));
    assert.match(wait, /try \{\s+CaptureUnknown\(pid\)\s+\}/, 'WaitForPage calls the capture on every look, in a try of its own (a window that goes away must not end the wait)');
    assert.ok(wait.indexOf('CaptureUnknown(pid)') < wait.indexOf('MainWindow(pid)'), 'before the page is asked for: a window that is gone a moment later is still written');
    const capture = script.slice(script.indexOf('CaptureUnknown(pid) {'), script.indexOf('\n}\n', script.indexOf('CaptureUnknown(pid) {')));
    assert.match(capture, /WinGetList\("ahk_pid " pid\)/, 'every window of the drive\'s pid, of any class');
    assert.match(capture, /Captured\.Has\(hwnd\) \|\| Captured\.Count >= 5/, 'once for each window (its handle), five at most');
    assert.match(capture, /kind != "" && kind != "unreadable"\)\s+continue/, 'a known page is not captured; a window of no page, or one that cannot be read, is');
    assert.match(capture, /Captured\[hwnd\] := true\s+Out\("note`t[^\n]*\n\s+DumpWindow\(hwnd, Map\(\)\)/, 'its note, then the window with every control: hwnd, class, title, and each control\'s class, text, checked and enabled');
    assert.ok(script.includes('Captured := Map()'), 'the table starts empty for each run of the script (one drive)');
  });

  it('lists the windows of the drive\'s pid in a dump too, never twice for the same window, and a window that goes away while it is read does not stop the others', () => {
    const dump = script.slice(script.indexOf('Dump() {'), script.indexOf('\nDumpWindow('));
    assert.match(dump, /seen := Map\(\)/);
    assert.match(dump, /WinGetList\("ahk_exe " name\)\s+DumpWindow\(hwnd, seen\)/, 'by the program\'s name, as before');
    assert.match(dump, /if \(DrivePid\) \{\s+try \{\s+for hwnd in WinGetList\("ahk_pid " DrivePid\)\s+DumpWindow\(hwnd, seen\)/, 'and by the pid the drive was given');
    const one = script.slice(script.indexOf('DumpWindow(hwnd, seen) {'), script.indexOf('\n}\n', script.indexOf('DumpWindow(hwnd, seen) {')));
    assert.match(one, /if \(seen\.Has\(hwnd\)\)\s+return\s+seen\[hwnd\] := true\s+try \{/);
    for (const kind of ['dump`twindow`t', 'dump`tcontrol`t']) assert.ok(one.includes(kind), kind);
    assert.ok(script.includes('DrivePid := pid') && script.includes('StartTick := A_TickCount'), 'the pid and the start are noted when the installer is started');
  });

  it('says, when the wait for a page ran out, whether the installer\'s process still runs, and how long after it started it was seen gone', () => {
    const words = script.slice(script.indexOf('ProcessWords(pid, goneAt) {'), script.indexOf('\n}\n', script.indexOf('ProcessWords(pid, goneAt) {')));
    assert.match(words, /ProcessExist\(pid\)\)\s+return "the installer's process \(pid " pid "\) still runs"/);
    assert.match(words, /ended, no later than " Round\(\(goneAt - StartTick\) \/ 1000, 1\) " seconds after it started"/);
    assert.match(script, /if \(!goneAt && !ProcessExist\(pid\)\)\s+goneAt := A_TickCount\s+; a window/, 'the first look at which the process was gone is kept');
  });
});

// ── what the refusal of /allusers and a process list are judged by ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('the refusal of /allusers', () => {
  const refused = { exitCode: 2, timedOut: false, consentSeen: false, elevation: { seen: false, elevated: null }, installed: [] };

  it('is right when the installer exits with a non-zero code, no UAC prompt came up and nothing was installed', () => {
    assert.deepEqual(refusalProblems(refused), []);
    assert.deepEqual(refusalProblems({ ...refused, elevation: { seen: true, elevated: false } }), []);
  });

  it('is wrong when it exits 0, does not exit, asks for elevation (consent.exe, an elevated process) or installs something', () => {
    assert.match(refusalProblems({ ...refused, exitCode: 0 }).join('\n'), /exited 0/);
    assert.match(refusalProblems({ ...refused, exitCode: null, timedOut: true }).join('\n'), /did not exit/);
    assert.match(refusalProblems({ ...refused, consentSeen: true }).join('\n'), /consent\.exe/);
    assert.match(refusalProblems({ ...refused, elevation: { seen: true, elevated: true } }).join('\n'), /elevated/);
    assert.match(refusalProblems({ ...refused, installed: ['the program folder is there'] }).join('\n'), /installed something: the program folder is there/);
  });
});

describe('the programs of an install', () => {
  it('are the processes that run from the program folder (AIM.exe, its Node, its tools), compared as Windows does; others are not', () => {
    const list = [
      { pid: 1, name: 'AIM.exe', path: String.raw`C:\Users\a\AppData\Local\Programs\AIM\AIM.exe` },
      { pid: 2, name: 'node.exe', path: String.raw`c:\users\a\appdata\local\programs\aim\resources\aim\node.exe` },
      { pid: 3, name: 'AIMP.exe', path: String.raw`C:\Users\a\AppData\Local\Programs\AIMP\AIMP.exe` },
      { pid: 4, name: 'AIM.exe', path: String.raw`C:\Other\AIM.exe` },
      { pid: 5, name: 'x.exe', path: null },
    ];
    assert.deepEqual(processesIn(list, String.raw`C:\Users\a\AppData\Local\Programs\AIM`).map((p) => p.pid), [1, 2]);
  });
});


describe('the silent update: the plan of its set-up drive', () => {
  it('is a driven install of the same installer over the current one: ffmpeg unticked, the Desktop shortcut ticked, Start when I sign in ticked, Run AIM unticked', () => {
    assert.deepEqual(DRIVES.silentUpdate, {
      kind: 'silentUpdate',
      treeBefore: [],
      changes: [
        { id: 'ffmpeg', line: 'ffmpeg', ticked: false },
        { id: 'desktop', line: 'Desktop shortcut', ticked: true },
      ],
      treeAfter: ['ffmpeg'],
      finishBefore: { run: true, signin: false },
      finishAfter: { run: false, signin: true },
      leftOut: ['ffmpeg'],
      shortcut: true,
      startEntry: 'on',
      aimRuns: false,
    });
  });

  it('becomes the script\'s arguments: the tool to leave out, the shortcut line, no Run AIM, the sign-in box', () => {
    const args = driveArgs(DRIVES.silentUpdate, { installer: String.raw`C:\w\x.exe`, resultFile: String.raw`C:\w\d.txt`, pageWait: 120, installWait: 1200 });
    assert.deepEqual(args.slice(5), ['untick=ffmpeg', 'tick=Desktop shortcut', 'run=off', 'signin=on']);
  });

  it('leaves out ffmpeg when it is optional, else the first optional tool that is not dnglab (which the upgrade has just put back), by the line\'s own words', () => {
    assert.equal(silentUpdateDrive(OPTIONAL), DRIVES.silentUpdate);
    const without = OPTIONAL.filter((tool) => tool.id !== 'ffmpeg');
    const other = silentUpdateDrive(without);
    assert.deepEqual(other.changes[0], { id: 'rclone', line: 'rclone', ticked: false });
    assert.deepEqual([other.leftOut, other.treeAfter], [['rclone'], ['rclone']]);
    const onlyDnglab = silentUpdateDrive([{ id: 'dnglab', label: 'dnglab' }, { id: 'hugin', label: 'Hugin' }]);
    assert.deepEqual(onlyDnglab.changes[0], { id: 'hugin', line: 'Hugin', ticked: false }, 'the line is found by its words: Hugin, not hugin');
    assert.throws(() => silentUpdateDrive([{ id: 'dnglab', label: 'dnglab' }]), /no optional tool to leave out/);
  });
});

describe('the silent update: switching the start entry off in Task Manager\'s way', () => {
  it('is 03 00 00 00 and the time as a FILETIME (eight bytes, 100 ns steps since 1601, little endian): 12 bytes', () => {
    assert.equal(taskManagerOff(0), '03000000' + '00803ED5DEB19D01', 'the Unix epoch is 116444736000000000 ticks');
    assert.equal(taskManagerOff(Date.UTC(2026, 11, 23, 10, 0, 0)).length, 24);
    assert.match(taskManagerOff(Date.UTC(2026, 11, 23, 10, 0, 0)), /^03000000[0-9A-F]{16}$/);
    assert.notEqual(taskManagerOff(1000), taskManagerOff(2000));
  });

  it('reads as disabled to the check\'s own judgement of a start entry (an odd first byte)', () => {
    assert.match(startEntryProblems({ run: `"${EXE}" --hidden`, approved: taskManagerOff(0) }, EXE, 'on').join('\n'), /says disabled/);
  });
});

describe('the silent update: the installer the updater starts', () => {
  const LOCAL_APP = String.raw`C:\Users\ci-agent\AppData\Local`;
  const CHECKED = String.raw`C:\ws\aim\dist\desktop\AIM-1.19.18-win-x64-setup.exe`;
  const cached = { pid: 9100, name: 'AIM-1.19.18-win-x64-setup.exe', path: String.raw`C:\Users\ci-agent\AppData\Local\aim-updater\pending\AIM-1.19.18-win-x64-setup.exe` };

  it('is the installer\'s file name run from the user\'s own app data (the updater\'s cache folder), and not the check\'s own copy or another program', () => {
    const list = [
      cached,
      { pid: 1, name: 'AIM-1.19.18-win-x64-setup.exe', path: CHECKED },
      { pid: 2, name: 'AIM-1.19.18-win-x64-setup.exe', path: String.raw`C:\Temp\AIM-1.19.18-win-x64-setup.exe` },
      { pid: 3, name: 'other.exe', path: String.raw`C:\Users\ci-agent\AppData\Local\aim-updater\pending\other.exe` },
      { pid: 4, name: 'AIM-1.19.18-win-x64-setup.exe', path: null },
    ];
    assert.deepEqual(updaterInstallersIn(list, { installer: CHECKED, local: LOCAL_APP }).map((process) => process.pid), [9100]);
    assert.deepEqual(updaterInstallersIn([{ ...cached, path: cached.path.toUpperCase(), name: cached.name.toUpperCase() }], { installer: CHECKED, local: LOCAL_APP.toLowerCase() }).map((process) => process.pid), [9100], 'compared as Windows does');
  });

  it('is any AIM installer\'s file name run from the user\'s app data when the installer is not known (--clean with a state file it cannot read), and still nothing else', () => {
    const list = [
      cached,
      { pid: 9101, name: 'AIM-1.20.0-win-x64-setup.exe', path: String.raw`C:\Users\ci-agent\AppData\Local\aim-updater\pending\AIM-1.20.0-win-x64-setup.exe` },
      { pid: 1, name: 'AIM-1.19.18-win-x64-setup.exe', path: CHECKED },
      { pid: 3, name: 'other.exe', path: String.raw`C:\Users\ci-agent\AppData\Local\aim-updater\pending\other.exe` },
      { pid: 4, name: 'AIM-1.19.18-win-x64-setup.exe', path: null },
      { pid: 5, name: 'AIM-1.19-win-x64-setup.exe', path: String.raw`C:\Users\ci-agent\AppData\Local\aim-updater\pending\AIM-1.19-win-x64-setup.exe` },
      { pid: 6, name: '.exe', path: String.raw`C:\Users\ci-agent\AppData\Local\aim-updater\pending\.exe` },
    ];
    assert.deepEqual(updaterInstallersIn(list, { installer: '', local: LOCAL_APP }).map((process) => process.pid), [9100, 9101]);
    assert.deepEqual(updaterInstallersIn([], { installer: '', local: LOCAL_APP }), []);
  });
});

describe('the silent update: the window watch', () => {
  it('watches the installer\'s file name, the old uninstaller\'s copies and the uninstaller itself', () => {
    assert.deepEqual(watchedPrograms(String.raw`C:\ws\AIM-1.19.18-win-x64-setup.exe`), ['AIM-1.19.18-win-x64-setup.exe', 'old-uninstaller.exe', 'Au_.exe', 'Uninstall AIM.exe']);
  });

  it('becomes the script\'s arguments: its mode, the names, the result file, the file that ends it and its own bound', () => {
    assert.deepEqual(watchArgs({ installer: String.raw`C:\ws\AIM-1.19.18-win-x64-setup.exe`, resultFile: String.raw`C:\w\watch.txt`, stopFile: String.raw`C:\w\stop.txt` }), [
      'mode=watch',
      'exe=AIM-1.19.18-win-x64-setup.exe,old-uninstaller.exe,Au_.exe,Uninstall AIM.exe',
      String.raw`result=C:\w\watch.txt`,
      String.raw`stop=C:\w\stop.txt`,
      `seconds=${WATCH_SECONDS}`,
    ]);
    assert.equal(watchArgs({ installer: String.raw`C:\ws\AIM-1.19.18-win-x64-setup.exe`, resultFile: 'r', stopFile: 's', seconds: RESTART_WATCH_SECONDS }).at(-1), `seconds=${RESTART_WATCH_SECONDS}`, 'each phase gives the watch its own limit');
  });

  it('is read from the result: that it ran, and each window it saw (the program, the class, the title)', () => {
    const result = parseDriveResult(resultText(['watching', 'a.exe,b.exe'], ['shown', 'a.exe', '#32770', 'AIM Setup'], ['shown', 'b.exe', 'Static', ''], ['unwatched', 'stopped', 5]));
    assert.equal(result.watching, 'a.exe,b.exe');
    assert.equal(result.unwatched, 'stopped', 'the last line, and how the watch ended: by the stop file');
    assert.equal(result.unwatchedAfter, '5', 'after how many seconds');
    assert.equal(parseDriveResult(resultText(['unwatched', 'limit', 1820])).unwatched, 'limit');
    assert.equal(parseDriveResult('').unwatched, undefined);
    assert.deepEqual(result.shown, [{ exe: 'a.exe', className: '#32770', title: 'AIM Setup' }, { exe: 'b.exe', className: 'Static', title: '' }]);
    assert.equal(parseDriveResult('').watching, undefined);
    assert.deepEqual(parseDriveResult('').shown, []);
  });

  it('is a failure when a window showed, and when it never ran (a silent run is proved by what the watch saw, so a watch that did not run proves nothing)', () => {
    const whole = { watching: 'a.exe', unwatched: 'stopped', ended: { exitCode: 0, timedOut: false } };
    assert.deepEqual(installerWindowProblems({ ...whole, shown: [] }), []);
    assert.match(installerWindowProblems({ ...whole, shown: [{ exe: 'AIM-1.19.18-win-x64-setup.exe', className: '#32770', title: 'AIM Setup' }] }).join('\n'), /an installer window showed: AIM-[\d.]+-[a-z0-9-]+-setup\.exe \(class #32770, 'AIM Setup'\)/);
    assert.match(installerWindowProblems({ ...whole, watching: undefined, unwatched: undefined, shown: [] }).join('\n'), /the window watch did not run/);
    assert.equal(installerWindowProblems({ ...whole, watching: undefined, unwatched: undefined, shown: [{ exe: 'x.exe', className: 'c', title: 't' }] }).length, 2);
  });

  it('is a failure when the watch did not last to the end of the update: no last line (it died half-way), an exit that is not 0, or a bound it did not keep, each in its own words', () => {
    const whole = { watching: 'a.exe', unwatched: 'stopped', shown: [] };
    assert.match(installerWindowProblems({ ...whole, unwatched: undefined, ended: { exitCode: 1, timedOut: false } }).join('\n'), /the window watch stopped before the update ended: its result has no unwatched line/);
    assert.match(installerWindowProblems({ ...whole, ended: { exitCode: 1, timedOut: false } }).join('\n'), /the window watch exited 1/);
    assert.match(installerWindowProblems({ ...whole, ended: { exitCode: null, timedOut: true } }).join('\n'), /the window watch did not finish within its bound/);
    assert.match(installerWindowProblems({ ...whole, unwatched: 'limit', unwatchedAfter: '1820', ended: { exitCode: 0, timedOut: false } }).join('\n'), /the window watch reached its own limit of 1820 s before the update ended, so it is not known whether an installer window showed after that/);
    assert.match(installerWindowProblems({ ...whole, unwatched: 'sideways', ended: { exitCode: 0, timedOut: false } }).join('\n'), /the window watch ended in a way the check does not know: 'sideways'/);
    assert.match(installerWindowProblems({ ...whole, ended: undefined }).join('\n'), /the window watch was not waited for to its end/);
    const unrun = installerWindowProblems({ ...whole, ended: { exitCode: null, timedOut: false, couldNotRun: true, output: 'spawn AutoHotkey64.exe ENOENT' } }).join('\n');
    assert.match(unrun, /the window watch could not be run or waited for: spawn AutoHotkey64\.exe ENOENT/, 'a watch whose promise failed has words of its own');
    assert.doesNotMatch(unrun, /exited null/);
    assert.match(installerWindowProblems({ ...whole, unwatched: undefined, error: 'a window could not be read', ended: { exitCode: 1, timedOut: false } }).join('\n'), /the watch said: a window could not be read/);
  });
});

describe('the silent update: the record, byte for byte', () => {
  it('is the same bytes before and after, or it is named with both', () => {
    assert.deepEqual(recordKeptProblems(recordBytes(['ffmpeg']), recordBytes(['ffmpeg'])), []);
    assert.deepEqual(recordKeptProblems(undefined, undefined), []);
    assert.match(recordKeptProblems(recordBytes(['ffmpeg']), recordBytes(['hugin'])).join(), /left-out-at-install\.txt is not as it was before the update: it held "[^"]*ffmpeg[^"]*", it holds "[^"]*hugin/);
    assert.match(recordKeptProblems(recordBytes(['ffmpeg']), undefined).join(), /it held "[^"]*ffmpeg[^"]*", it holds nothing/);
    assert.match(recordKeptProblems(undefined, recordBytes([])).join(), /it held nothing, it holds "/);
  });
});

describe('the silent update: what the choices are after it', () => {
  const before = { record: recordBytes(['ffmpeg']), present: ['rclone', 'restic', 'dnglab', 'hugin'], shortcut: true, run: `"${EXE}" --hidden`, approved: taskManagerOff(5) };
  const around = { leftOut: ['ffmpeg'], ids: ALL_IDS_FOR_PURE, link: String.raw`C:\Users\ci-agent\Desktop\AIM.lnk` };

  it('finds nothing wrong when the record, the tools\' folders, the shortcut, the Run value and the approval are as they were', () => {
    assert.deepEqual(keptChoicesProblems(before, { ...before }, around), []);
  });

  it('names a record that is not the bytes it was, even when it is right for the tools left out', () => {
    const wrongBefore = { ...before, record: recordBytes(['ffmpeg', 'hugin']) };
    assert.match(keptChoicesProblems(wrongBefore, { ...before }, around).join(), /is not as it was before the update/);
  });

  it('names each choice that was lost: the record, the left-out tool\'s folder, the shortcut, the Run value, the approval', () => {
    const lost = (change) => keptChoicesProblems(before, { ...before, ...change }, around).join('\n');
    assert.match(lost({ record: recordBytes([]) }), /left-out-at-install\.txt holds/);
    assert.match(lost({ record: undefined }), /left-out-at-install\.txt is not there/);
    assert.match(lost({ present: [...before.present, 'ffmpeg'] }), /ffmpeg's folder is still there, it was left out/);
    assert.match(lost({ present: ['rclone'] }), /restic's folder is not there, it was not left out/);
    assert.match(lost({ shortcut: false }), /the desktop shortcut .*AIM\.lnk is not there/);
    assert.match(lost({ run: undefined }), /the Run value .* changed: it was `"[^`]+" --hidden`, it is not there/);
    assert.match(lost({ run: `"${EXE}"` }), /the Run value .* changed: it was .*--hidden.*, it is `"[^`]+"`/);
    assert.match(lost({ approved: undefined }), /the StartupApproved value .* changed: it was 03000000.*, it is not there/);
    assert.match(lost({ approved: '020000000000000000000000' }), /the StartupApproved value .* changed: it was 03000000.*, it is 020000000000000000000000/);
  });

  it('compares the approval without regard to case (reg writes hexadecimal in capitals), and reads the bytes, not the first one', () => {
    assert.deepEqual(keptChoicesProblems(before, { ...before, approved: before.approved.toLowerCase() }, around), []);
    assert.equal(keptChoicesProblems(before, { ...before, approved: `03000000${'0'.repeat(16)}` }, around).length, 1, 'the time bytes count too: an update that rewrote the value is a change');
  });
});

describe('the silent update: that the install ran', () => {
  const ran = { installerSeen: true, installerEnded: true, installingSaid: true, recordWrittenAt: 5000, since: 1000, next: '1.19.19' };

  it('is nothing to name when the installer was seen and ended, AIM logged the install, and a file the install writes was written after the update began', () => {
    assert.deepEqual(installRanProblems(ran), []);
  });

  it('is one failure that names what could not be shown, each reason', () => {
    const named = (change) => installRanProblems({ ...ran, ...change });
    assert.match(named({ installerSeen: false }).join('\n'), /^the install did not run: the installer was never seen running from the updater's cache folder$/);
    assert.match(named({ installerEnded: false }).join('\n'), /^the install did not run: the installer was still running at the bound/);
    assert.match(named({ installingSaid: false }).join('\n'), /^the install did not run: AIM's shell log has no 'aim: update: installing 1\.19\.19' line/);
    assert.match(named({ recordWrittenAt: 900 }).join('\n'), /^the install did not run: left-out-at-install\.txt was not written after the update began/);
    assert.match(named({ recordWrittenAt: undefined }).join('\n'), /^the install did not run: left-out-at-install\.txt is not there/);
    const nothing = named({ installerSeen: false, installerEnded: false, installingSaid: false, recordWrittenAt: 900 });
    assert.equal(nothing.length, 1);
    assert.equal(nothing[0].split('; ').length, 3, 'an installer never seen has no end to name, the other reasons are named in the one failure');
  });
});

describe('the silent update: starting a program that is not waited for', () => {
  it('starts it detached, with the given environment on top of the check\'s own, no window of the check\'s and no wait, and answers its pid once it has started', async () => {
    const calls = [];
    const child = { pid: 321, unref: () => calls.push('unref'), once: (event, listener) => { if (event === 'spawn') Promise.resolve().then(listener); } };
    const started = await startProgram(String.raw`C:\AIM\AIM.exe`, ['--hidden'], { env: { AIM_UPDATE_FEED: 'http://127.0.0.1:1' }, cwd: String.raw`C:\AIM`, spawnProgram: (file, args, options) => { calls.push({ file, args, options }); return child; }, baseEnv: { PATH: 'x', AIM_UPDATE_FEED: 'old' } });
    assert.deepEqual(started, { pid: 321 });
    assert.deepEqual(calls[0], { file: String.raw`C:\AIM\AIM.exe`, args: ['--hidden'], options: { cwd: String.raw`C:\AIM`, env: { PATH: 'x', AIM_UPDATE_FEED: 'http://127.0.0.1:1' }, detached: true, stdio: 'ignore', windowsHide: false } });
    assert.equal(calls[1], 'unref');
  });

  it('rejects with the reason when the program cannot be started', async () => {
    const child = { pid: undefined, unref: () => undefined, once: (event, listener) => { if (event === 'error') Promise.resolve().then(() => listener(new Error('spawn ENOENT'))); } };
    await assert.rejects(startProgram(String.raw`C:\nothing.exe`, [], { env: {}, spawnProgram: () => child, baseEnv: {} }), /spawn ENOENT/);
  });
});

describe('the time the check may take', () => {
  it('is within its stage\'s bound when every step runs to its own bound and the clean-up has to uninstall', () => {
    assert.ok(WORST_CASE_SECONDS <= INSTALL_CHECK_MINUTES * 60, `${WORST_CASE_SECONDS} s is more than ${INSTALL_CHECK_MINUTES} minutes`);
    assert.ok(WORST_CASE_SECONDS > (INSTALL_CHECK_MINUTES - 10) * 60, 'the bound is not padded by more than ten minutes');
  });
});

// ── the whole run, over a world of fakes ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const LOCAL = String.raw`C:\Users\ci-agent\AppData\Local`;
const WORK = String.raw`C:\ws\aim`;
const INSTALLER = String.raw`C:\ws\aim\dist\desktop\AIM-1.19.18-win-x64-setup.exe`;
const UNINSTALLER = `${PROGRAM}\\Uninstall AIM.exe`;
const TOOLS = `${PROGRAM}\\resources\\aim\\tools\\win32-x64`;
const DATA = `${LOCAL}\\AIM`;
const ALL_IDS = OPTIONAL.map((tool) => tool.id);
const GUID = '183c12ea-0d9f-52f4-aca7-a38824698a3a';
const ROAMING = String.raw`C:\Users\ci-agent\AppData\Roaming`;
const TEMP_DIR = String.raw`C:\Users\ci-agent\AppData\Local\Temp`;
const LINK = `${ROAMING}\\Microsoft\\Windows\\Start Menu\\Programs\\AIM.lnk`;
const PROFILE = String.raw`C:\Users\ci-agent`;
const DESKTOP_LINK = `${PROFILE}\\Desktop\\AIM.lnk`;
const ZIP = String.raw`C:\ws\aim\dist\desktop\AIM-1.19.18-win-x64.zip`;
const zipMarkers = (ids) => [...ids.map((id) => `resources/aim/tools/win32-x64/${id}/.aim-tool.json`), ZIP_UPDATE_ENTRY];

/** The installer's own process, the pid the drive's `started` line gives, as it runs on after its window closed. */
const LINGERING = Object.freeze({ pid: 4242, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER });

/** The copy NSIS runs the uninstaller from, as it runs on after the uninstaller itself returned. */
const COPY = Object.freeze({ pid: 710, name: 'Au_.exe', path: `${TEMP_DIR}\\~nsu.tmp\\Au_.exe`, commandLine: `"${TEMP_DIR}\\~nsu.tmp\\Au_.exe" _?=${PROGRAM}\\` });
/** The copies of ANOTHER NSIS program's uninstaller (the same name, the same temp folder, another `_?=`; none; no command line at all). */
const FOREIGN_COPIES = Object.freeze([
  Object.freeze({ pid: 712, name: 'Au_.exe', path: `${TEMP_DIR}\\~nsuX.tmp\\Au_.exe`, commandLine: `"${TEMP_DIR}\\~nsuX.tmp\\Au_.exe" _?=C:\\Program Files\\Other\\` }),
  Object.freeze({ pid: 713, name: 'Au_.exe', path: `${TEMP_DIR}\\~nsuY.tmp\\Au_.exe`, commandLine: `"${TEMP_DIR}\\~nsuY.tmp\\Au_.exe"` }),
  Object.freeze({ pid: 714, name: 'Au_.exe', path: `${TEMP_DIR}\\~nsuZ.tmp\\Au_.exe`, commandLine: null }),
]);

const lower = (p) => p.toLowerCase();
const DIR = Symbol('a folder');
const SHELL_LOG = `${DATA}\\logs\\shell.log`;
/** The installer the updater starts: the same file name as the lane's installer, from the updater's cache folder. */
const UPDATER_INSTALLER = Object.freeze({ pid: 9100, name: 'AIM-1.19.18-win-x64-setup.exe', path: `${LOCAL}\\aim-updater\\pending\\AIM-1.19.18-win-x64-setup.exe` });
/** The updater's cache folder, where the installer it downloaded is kept. */
const UPDATER_CACHE = `${LOCAL}\\aim-updater`;
const UPDATER_PENDING = `${UPDATER_CACHE}\\pending`;
/** What lies beside the updater's cache folder under the user's app data, and is none of the check's: the clean-up must leave each alone. */
const NOT_THE_CACHE = Object.freeze([`${LOCAL}\\aim-updater-old\\pending\\x.exe`, `${LOCAL}\\other-updater\\pending\\x.exe`, `${LOCAL}\\aim-updater.txt`, `${LOCAL}\\Programs\\Other\\other.exe`]);
/** The AIM the silent update starts: the shell and the server. */
const AIM_UPDATING = Object.freeze([
  Object.freeze({ pid: 600, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` }),
  Object.freeze({ pid: 601, name: 'node.exe', path: `${PROGRAM}\\resources\\aim\\node.exe` }),
]);

/** The last line a fake window watch writes: how it ended (by the stop file, by its own limit) or the error that killed it. */
function watchLastLine(silent, seconds) {
  if (silent.watchDies) return ['error', 'the watch died'];
  return silent.watchLimit ? ['unwatched', 'limit', seconds] : ['unwatched', 'stopped', 3];
}

/** How the fake window watch's process ended. */
function watchRun(silent) {
  if (silent.watchDies) return { exitCode: 1, timedOut: false, output: '' };
  return { exitCode: silent.watchTimesOut ? null : 0, timedOut: silent.watchTimesOut === true, output: '' };
}

/** A Windows PC as far as the check looks at it: files, the registry's few keys, processes and a clock (sleep moves it and runs what was due). The installer, the uninstaller and AIM are simulated by it. */
function makeWorld(options = {}) {
  const world = {
    clock: 0,
    files: new Map(),
    uninstall: [],
    machine: options.machine ?? [],
    run: undefined,
    approved: undefined,
    softwareKeys: [],
    processes: [],
    pending: [],
    elevated: options.elevated ?? false,
    consent: options.consent ?? false,
    installerRunning: false,
    log: [],
    stateData: undefined,
    stateWrites: 0,
    calls: [],
    driveStarts: [],
    deleted: [],
    feeds: [],
    gets: [],
    started: [],
    watches: [],
    shown: [],
    approvedWrites: [],
    options,
  };
  const put = (p, data = DIR) => {
    let at = p;
    while (at.includes('\\')) {
      if (!world.files.has(lower(at)) || at === p) world.files.set(lower(at), { path: at, data: at === p ? data : DIR, mtime: world.clock });
      at = at.slice(0, at.lastIndexOf('\\'));
    }
  };
  const childrenOf = (p) => [...world.files.values()].filter((entry) => lower(entry.path).startsWith(`${lower(p)}\\`) && !entry.path.slice(p.length + 1).includes('\\')).map((entry) => entry.path.slice(p.length + 1));
  const removeTree = (p) => {
    for (const key of world.files.keys()) if (key === lower(p) || key.startsWith(`${lower(p)}\\`)) world.files.delete(key);
  };
  const sizeOf = (p) => [...world.files.values()].filter((entry) => lower(entry.path).startsWith(`${lower(p)}\\`) && entry.data !== DIR).reduce((sum, entry) => sum + entry.data.length, 0);
  Object.assign(world, { put, childrenOf, removeTree, sizeOf });
  for (const kept of options.keep ?? []) put(kept, Buffer.alloc(5));
  world.at = (ms, action) => world.pending.push({ at: world.clock + ms, action });
  /** The kind of the next driven install: the first over nothing is the new install, the first over an install the upgrade, the one after that the silent update's set-up. */
  world.kindNow = () => {
    if (!world.files.has(lower(PROGRAM))) return 'new';
    return world.upgraded ? 'silentUpdate' : 'upgrade';
  };
  world.noteDriveStart = (args, limitMs) => {
    if (args.some((arg) => arg.startsWith('mode='))) return;
    world.driveStarts.push({ kind: world.kindNow(), at: world.clock, lingering: world.processes.some((p) => p.pid === LINGERING.pid), args, limitMs });
  };
  /** The drive script's own fact: 1 when the installer's process still existed when its window closed (it lingers), else 0. */
  world.closedProc = (kind) => (options.lingers?.(kind) === undefined ? 0 : 1);
  world.lingerProcess = (ms) => {
    if (ms === undefined) return;
    world.processes.push(options.lingerAs ?? LINGERING);
    if (ms < Infinity) world.at(ms, () => world.end(LINGERING.pid));
  };
  world.end = (pid) => {
    world.processes = world.processes.filter((p) => p.pid !== pid);
    if (world.stray?.pid === pid) world.stray = undefined;
  };
  world.sleep = async (ms) => {
    world.clock += ms;
    for (const item of world.pending.filter((p) => p.at <= world.clock)) {
      world.pending.splice(world.pending.indexOf(item), 1);
      item.action();
    }
  };

  const unticked = () => {
    const record = world.files.get(lower(`${TOOLS}\\left-out-at-install.txt`))?.data;
    return record === undefined ? [] : record.toString('latin1').split('\r\n').slice(1).filter((line) => line !== '');
  };
  world.unticked = unticked;
  const installFiles = (leftOut, signin, shortcut = false) => {
    put(PROGRAM);
    if (shortcut) put(DESKTOP_LINK, Buffer.alloc(20));
    put(`${PROGRAM}\\AIM.exe`, Buffer.alloc(1000));
    put(UNINSTALLER, Buffer.alloc(100));
    for (const id of ALL_IDS) if (!leftOut.includes(id)) put(`${TOOLS}\\${id}\\${id}.exe`, Buffer.alloc(10_000));
    put(`${TOOLS}\\left-out-at-install.txt`, options.record?.(leftOut) ?? recordBytes(leftOut));
    const kb = Math.round(sizeOf(PROGRAM) / 1024) * (options.sizeFactor ?? 1);
    world.uninstall = [{ keyName: GUID, values: [{ name: 'DisplayName', type: 'REG_SZ', data: 'AIM 1.19.18' }, { name: 'DisplayVersion', type: 'REG_SZ', data: '1.19.18' }, { name: 'UninstallString', type: 'REG_SZ', data: `"${UNINSTALLER}" /currentuser` }, { name: 'EstimatedSize', type: 'REG_DWORD', data: `0x${kb.toString(16)}` }] }];
    world.softwareKeys = [GUID];
    if (signin) {
      world.run = `"${PROGRAM}\\AIM.exe" --hidden`;
      world.approved = '020000000000000000000000';
    } else {
      world.run = undefined;
      world.approved = undefined;
    }
  };
  const installed = () => world.files.has(lower(PROGRAM));
  const lines = (before, after, boxBefore, boxAfter, closed = true, closedProc = 0) => [
    ['started', 4242],
    ['page', 'components', 'AIM Setup: Installation Options'],
    ['static', 'components', COMPONENTS_HEADING],
    ...treeOf(before).map((line) => ['tree', 'before', line.index, line.image, line.text]),
    ...[...REQUIRED, ...OPTIONAL.map((tool) => tool.label), SHORTCUT.label].map((label, index) => ['desc', index, 30, 80, 220, 'control', `about ${label}`]),
    ...treeOf(after).map((line) => ['tree', 'after', line.index, line.image, line.text]),
    ['page', 'finish', 'AIM Setup: Completed'],
    ['static', 'finish', FINISH_HEADING],
    ['box', 'before', 'Run AIM', boxBefore.run ? 1 : 0],
    ['box', 'before', 'Start when I sign in', boxBefore.signin ? 1 : 0],
    ['box', 'after', 'Run AIM', boxAfter.run ? 1 : 0],
    ['box', 'after', 'Start when I sign in', boxAfter.signin ? 1 : 0],
    ...(closed ? [['closed', 2], ['closedproc', closedProc]] : []),
  ];

  /** The unticked lines as the page opens and after the drive's clicks: the shortcut line is unticked on a first install and ticked when AIM's shortcut is there. */
  const choicesOf = (given, leftOut, linkThere) => {
    const before = [...(leftOut ?? []), ...(linkThere ? [] : ['desktop'])];
    const lineId = (line) => (line === SHORTCUT.label ? SHORTCUT.id : line);
    const afterUnticking = given.untick === undefined ? before : [...before, lineId(given.untick)];
    const after = given.tick === undefined ? afterUnticking : afterUnticking.filter((id) => id !== lineId(given.tick));
    return { before, after, leftOutAfter: after.filter((id) => id !== 'desktop'), shortcutAfter: !after.includes('desktop') };
  };

  const drive = (args) => {
    const given = Object.fromEntries(args.map((arg) => [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]));
    if (options.scriptLoadError !== undefined) return 2; // AutoHotkey could not load the script: no result file, exit 2, in every mode
    if (given.mode === 'close') {
      world.calls.push('close windows');
      return 0;
    }
    if (given.mode === 'dump') {
      world.calls.push('dump windows');
      world.put(given.result, Buffer.from(`${(options.dumpLines ?? [['dump', 'window', 1, '#32770', 'AIM Setup: Completed'], ['dump', 'control', 'Button', 'Run AIM', 'checked=1', 'enabled=1']]).map((line) => line.join('\t')).join('\n')}\n`));
      return 0;
    }
    const upgrade = installed();
    const kind = world.kindNow();
    if (kind === 'upgrade') world.upgraded = true;
    const { before, after, leftOutAfter, shortcutAfter } = choicesOf(given, upgrade ? unticked() : undefined, upgrade && world.files.has(lower(DESKTOP_LINK)));
    const signinBefore = upgrade && world.run !== undefined;
    const boxBefore = { run: true, signin: signinBefore };
    const boxAfter = { run: given.run === 'on', signin: given.signin === 'on' };
    const closedProc = world.closedProc(kind);
    const text = options.driveText?.(kind, lines(before, after, boxBefore, boxAfter, true, closedProc)) ?? lines(before, after, boxBefore, boxAfter, true, closedProc);
    world.put(given.result, Buffer.from(`${text.map((line) => (Array.isArray(line) ? line.join('\t') : line)).join('\n')}\n`));
    if (options.driveFails?.(kind)) return 1;
    if (upgrade) world.removeTree(PROGRAM);
    installFiles(leftOutAfter, boxAfter.signin, shortcutAfter);
    options.afterInstall?.(world, kind);
    // the installer's process outliving its window (options.lingers: the milliseconds, per kind of drive; Infinity: for ever)
    world.lingerProcess(options.lingers?.(kind));
    if (boxAfter.run) {
      const aim = [{ pid: 500, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` }, { pid: 501, name: 'node.exe', path: `${PROGRAM}\\resources\\aim\\node.exe` }];
      if (options.aimAppearsAfterMs === undefined) world.processes.push(...aim);
      else if (options.aimAppearsAfterMs < Infinity) world.at(options.aimAppearsAfterMs, () => world.processes.push(...aim));
      world.put(DATA);
      world.put(`${DATA}\\config`);
      world.at(options.startsAfterMs ?? 20_000, () => {
        if (options.neverWrites !== true) world.put(`${DATA}\\desktop.json`, Buffer.from(JSON.stringify({ webPort: 8000, startAtSignIn: options.settingsSignIn ?? world.run !== undefined })));
      });
    }
    return 0;
  };

  // The silent update, as the real one goes (options.silent says what goes wrong): AIM is started with the feed, says its update is ready, stops itself and installs on that stop; the installer the
  // updater starts runs from the updater's cache folder, shows no window, writes the install again and ends; nothing starts AIM again.
  const silent = options.silent ?? {};
  world.shellLines = [];
  const shellLog = (line) => {
    if (silent.noShellLog) return;
    world.shellLines.push(line);
    const old = world.files.get(lower(SHELL_LOG))?.data;
    world.put(SHELL_LOG, Buffer.concat([old === undefined || old === DIR ? Buffer.alloc(0) : old, Buffer.from(`2026-12-23T10:00:00.000Z ${line}\n`)]));
  };
  world.shellLog = shellLog;
  world.silentInstall = (flaws = silent) => {
    const { run, approved } = world;
    const leftOut = unticked();
    const hadLink = world.files.has(lower(DESKTOP_LINK));
    const recordBefore = world.files.get(lower(`${TOOLS}\\left-out-at-install.txt`))?.mtime;
    world.removeTree(PROGRAM);
    if (flaws.dropsShortcut) world.removeTree(DESKTOP_LINK);
    installFiles(flaws.bringsToolBack ? [] : leftOut, false, flaws.dropsShortcut ? false : hadLink);
    if (flaws.wrongRecord) world.put(`${TOOLS}\\left-out-at-install.txt`, recordBytes(['hugin']));
    if (flaws.recordNotRewritten) world.files.get(lower(`${TOOLS}\\left-out-at-install.txt`)).mtime = recordBefore;
    world.run = flaws.changesRun ? `"${PROGRAM}\\AIM.exe" --hidden --other` : run;
    world.approved = flaws.resetsApproval ? '020000000000000000000000' : approved;
    if (flaws.wrongVersion) world.uninstall[0].values.find((value) => value.name === 'DisplayVersion').data = '1.19.17';
  };
  /** The AIM the restart update starts: the shell, the server and a child of the shell (a renderer), as the process list shows them. */
  const restartFlaws = options.restart ?? {};
  const AIM_BACK = Object.freeze([
    Object.freeze({ pid: 800, ppid: 4000, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` }),
    Object.freeze({ pid: 801, ppid: 800, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` }),
    Object.freeze({ pid: 802, ppid: 800, name: 'node.exe', path: `${PROGRAM}\\resources\\aim\\node.exe` }),
  ]);
  const UPDATED_LINE = 'aim: update: started by the installer after an update';
  /** The restart update, as the real one goes: AIM is told to restart on its ready update, says so, stops, the installer runs silent and forced, and the new AIM comes back by itself, once, with the shell log saying who started it. */
  const startRestart = () => {
    const flaws = restartFlaws;
    world.processes.push(...AIM_UPDATING);
    if (flaws.neverReady) {
      if (flaws.updateLine !== undefined) world.at(5000, () => shellLog(flaws.updateLine));
      return;
    }
    // the time of the ready line (flaws.readyAfterMs: a slow download), AIM's own end (flaws.stopAfterMs after it: a slow stop) and the steps that follow it, each a second after the one before
    const readyMs = flaws.readyAfterMs ?? 5000;
    const stopMs = readyMs + (flaws.stopAfterMs ?? 1000);
    world.at(readyMs, () => shellLog('aim: update: 1.19.19 is ready: it installs when AIM restarts to update or quits'));
    if (flaws.aimStays) return;
    world.at(stopMs, () => {
      if (!flaws.noRestartingLine) shellLog('aim: update: restarting to install 1.19.19: AIM stops first');
      if (!flaws.noInstallingLine) shellLog('aim: update: installing 1.19.19 and starting it');
      const args = ['--updated', ...(flaws.notSilent ? [] : ['/S']), ...(flaws.notForced ? [] : ['--force-run'])];
      if (!flaws.noExecutingLine) shellLog(`aim: update: updater: Executing: ${UPDATER_INSTALLER.path} with args: ${args}`);
      for (const aim of AIM_UPDATING) world.end(aim.pid);
    });
    // the settings the app writes once it has stepped around a port in use (shell.ts `portsForStart`): the whole file, with the pair
    if (flaws.ports) world.at(stopMs + 1000 + (flaws.installMs ?? 30_000) + 1000, () => world.put(`${DATA}\\desktop.json`, Buffer.from(JSON.stringify({ ...flaws.ports, startAtSignIn: true }))));
    world.at(stopMs + 1000, () => {
      world.processes.push(UPDATER_INSTALLER);
      world.put(UPDATER_INSTALLER.path, Buffer.alloc(10));
      if (flaws.windowShown) world.shown.push([UPDATER_INSTALLER.name, '#32770', 'AIM Setup']);
    });
    world.at(stopMs + 1000 + (flaws.installMs ?? 30_000), () => {
      world.end(UPDATER_INSTALLER.pid);
      if (!flaws.noInstall) world.silentInstall(flaws);
      flaws.afterInstall?.(world);
    });
    if (flaws.aimNeverBack) return;
    world.at(stopMs + 1000 + (flaws.installMs ?? 30_000) + (flaws.backAfterMs ?? 3000), () => {
      world.processes.push(...AIM_BACK);
      if (flaws.twoAims) world.processes.push({ pid: 810, ppid: 4000, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` });
      if (!flaws.noUpdatedLine) shellLog(UPDATED_LINE);
      if (flaws.updatedLineTwice) shellLog(UPDATED_LINE);
    });
  };
  const startAim = (file, args, env, cwd) => {
    world.started.push({ file, args, env, cwd });
    world.aimStartedAt ??= world.clock;
    if (env.AIM_UPDATE_TEST_ACT === '1') {
      startRestart();
      return;
    }
    if (silent.startFails) throw new Error('the program could not be started');
    world.processes.push(...AIM_UPDATING);
    if (silent.neverReady) {
      if (silent.updateLine !== undefined) world.at(5000, () => shellLog(silent.updateLine));
      return;
    }
    // the time of the ready line (silent.readyAfterMs: a slow download), AIM's own end (silent.stopAfterMs after it: a slow stop) and the steps that follow it, each a second after the one before
    const readyMs = silent.readyAfterMs ?? 5000;
    const stopMs = readyMs + (silent.stopAfterMs ?? 1000);
    world.at(readyMs, () => shellLog('aim: update: 1.19.19 is ready: it installs when AIM restarts to update or quits'));
    if (silent.aimStays) return;
    world.at(stopMs, () => {
      if (!silent.noInstallingLine) shellLog('aim: update: installing 1.19.19');
      for (const aim of AIM_UPDATING) world.end(aim.pid);
    });
    if (silent.installerNeverStarts) return;
    world.at(stopMs + 1000, () => {
      if (!silent.installerUnseen) world.processes.push(UPDATER_INSTALLER);
      world.put(UPDATER_INSTALLER.path, Buffer.alloc(10));
      if (silent.windowShown) world.shown.push([UPDATER_INSTALLER.name, '#32770', 'AIM Setup']);
    });
    world.at(stopMs + 1000 + (silent.installMs ?? 30_000), () => {
      if (!silent.installerNeverEnds) world.end(UPDATER_INSTALLER.pid);
      if (!silent.noInstall) world.silentInstall();
      if (silent.startsAim) world.processes.push({ pid: 700, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` });
    });
  };

  const deps = {
    env: { LOCALAPPDATA: LOCAL, APPDATA: ROAMING, TEMP: TEMP_DIR, USERPROFILE: PROFILE },
    version: '1.19.18',
    installer: INSTALLER,
    zipFile: ZIP,
    zipEntries: async () => (options.zipEntries === undefined ? zipMarkers(ALL_IDS) : options.zipEntries),
    workDir: WORK,
    expected: EXPECTED,
    sampleMs: 1000,
    log: (line) => world.log.push(line),
    now: () => world.clock,
    sleep: world.sleep,
    fs: {
      exists: async (p) => world.files.has(lower(p)),
      read: async (p) => {
        // silent.readyAfterLastLook: AIM writes its ready line only after the wait's last look at the shell log, at the first read of it that comes at the same time as the read before it (no pause between them) at or after the bound
        if (silent.readyAfterLastLook && lower(p) === lower(SHELL_LOG)) {
          if (world.aimStartedAt !== undefined && !world.lateReadyWritten && world.clock >= world.aimStartedAt + BOUNDS.updateReady * 1000 && world.clock === world.lastShellReadAt) {
            world.lateReadyWritten = true;
            shellLog('aim: update: 1.19.19 is ready: it installs when AIM restarts to update or quits');
          }
          world.lastShellReadAt = world.clock;
        }
        const entry = world.files.get(lower(p));
        return entry === undefined || entry.data === DIR ? undefined : entry.data;
      },
      list: async (p) => (world.files.has(lower(p)) ? world.childrenOf(p) : null),
      remove: async (p) => world.removeTree(p),
      write: async (p, text) => {
        world.put(p, Buffer.from(text));
        if (lower(p).endsWith('install-check-watch-stop.txt')) {
          const done = world.watchDone;
          world.watchDone = undefined;
          done?.();
        }
      },
      modified: async (p) => world.files.get(lower(p))?.mtime,
      sizeOf: async (p) => world.sizeOf(p),
      readTail: async (p, maxBytes) => {
        const entry = world.files.get(lower(p));
        if (entry === undefined || entry.data === DIR) return undefined;
        return { bytes: entry.data.subarray(Math.max(0, entry.data.length - maxBytes)), cut: entry.data.length > maxBytes };
      },
    },
    registry: {
      query: async (key) => {
        if (key === UNINSTALL_KEY) return world.uninstall.map((entry) => ({ key: `${UNINSTALL_KEY}\\${entry.keyName}`, values: entry.values }));
        if (MACHINE_KEYS.includes(key)) return key === MACHINE_KEYS[0] ? world.machine.map((entry) => ({ key: `${key}\\${entry.keyName}`, values: entry.values })) : [];
        if (key === RUN_KEY) return [{ key, values: world.run === undefined ? [] : [{ name: ENTRY_NAME, type: 'REG_SZ', data: world.run }] }];
        if (key === APPROVED_KEY) return [{ key, values: world.approved === undefined ? [] : [{ name: ENTRY_NAME, type: 'REG_BINARY', data: world.approved }] }];
        return [];
      },
      setBinary: async (key, name, hex) => {
        if (key !== APPROVED_KEY || name !== ENTRY_NAME) throw new Error(`unexpected write of ${key} ${name}`);
        world.approvedWrites.push(hex);
        world.approved = hex;
      },
      deleteValue: async (key) => {
        world.deleted.push(`value ${key}`);
        if (key === RUN_KEY) world.run = undefined;
        if (key === APPROVED_KEY) world.approved = undefined;
      },
      deleteKey: async (key) => {
        world.deleted.push(`key ${key}`);
        world.uninstall = world.uninstall.filter((entry) => `${UNINSTALL_KEY}\\${entry.keyName}` !== key);
        world.softwareKeys = world.softwareKeys.filter((name) => `HKCU\\Software\\${name}` !== key);
      },
    },
    processes: {
      list: async () => {
        if (silent.listFailsOnce && !world.listFailed && world.processes.some((p) => p.pid === UPDATER_INSTALLER.pid)) {
          world.listFailed = true;
          throw new Error('the process list could not be read');
        }
        // the first look at the processes after AIM was started (silent.listFailsAfterStart): the one that ends an AIM whose update was not ready
        if (silent.listFailsAfterStart && !world.listFailed && world.started.length > 0) {
          world.listFailed = true;
          throw new Error('the process list could not be read');
        }
        return [
        ...world.processes,
        ...(world.installerRunning ? [{ pid: 9000, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER }] : []),
        ...(world.installerRunning && world.consent ? [{ pid: 9001, name: 'consent.exe', path: null }] : []),
        ...(world.stray === undefined ? [] : [world.stray]),
        ];
      },
      end: async (pid) => {
        world.calls.push(`end ${pid}`);
        world.end(pid);
      },
      elevationOf: async () => world.elevated,
    },
    runAhk: async (args, runOptions) => {
      if (args.includes('mode=watch')) {
        const given = Object.fromEntries(args.map((arg) => [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]));
        // the first watch is the silent update's, the second the restart update's
        const flaws = world.watches.length === 0 ? silent : restartFlaws;
        if (flaws.watchRejects) throw new Error('AutoHotkey could not be started');
        world.calls.push('watch windows');
        world.watches.push({ ...given, startedAt: world.clock, startedBeforeAim: world.started.length === world.watches.length });
        await new Promise((resolve) => {
          world.watchDone = resolve;
        });
        const lines = [...(flaws.noWatch ? [] : [['watching', given.exe]]), ...world.shown.map((window) => ['shown', ...window]), watchLastLine(flaws, Number(given.seconds))];
        world.put(given.result, Buffer.from(`${lines.map((line) => line.join('\t')).join('\n')}\n`));
        world.shown = [];
        return watchRun(flaws);
      }
      if (options.timedOutOutput !== undefined && !args.some((arg) => arg.startsWith('mode='))) {
        world.installerRunning = true;
        await world.sleep(1000);
        world.installerRunning = false;
        return { exitCode: null, timedOut: true, output: options.timedOutOutput };
      }
      world.noteDriveStart(args, runOptions?.timeoutMs);
      world.installerRunning = true;
      await world.sleep(1000);
      world.installerRunning = false;
      const exitCode = drive(args);
      return { exitCode, timedOut: false, output: exitCode === 0 ? '' : (options.scriptLoadError ?? '') };
    },
    run: async (file, args) => {
      world.calls.push(`run ${path.win32.basename(file)} ${args.join(' ')}`);
      if (file === INSTALLER) {
        world.installerRunning = options.fastRefusal !== true;
        await world.sleep(500);
        world.installerRunning = false;
        if (options.allUsersInstalls) installFiles([], false);
        return { exitCode: options.allUsersExit ?? 2, timedOut: false };
      }
      if (args[0] === '--quit') {
        world.processes = world.processes.filter((p) => !lower(p.path ?? '').startsWith(lower(PROGRAM)) || options.quitLeaves === true || p.sticky === true);
        return { exitCode: options.quitExit ?? 0, timedOut: false };
      }
      if (file === UNINSTALLER) {
        if (options.leavesCopy === true) world.processes.push({ pid: 700, name: 'Un_A.exe', path: `${TEMP_DIR}\\~nsuA.tmp\\Un_A.exe`, commandLine: `"${TEMP_DIR}\\~nsuA.tmp\\Un_A.exe" _?=${PROGRAM}` });
        if (options.copyLingersMs !== undefined) {
          world.processes.push(COPY);
          if (options.copyLingersMs < Infinity) world.at(options.copyLingersMs, () => world.end(COPY.pid));
        }
        if (options.uninstallDoesNothing !== true) {
          world.at(15_000, () => {
            world.removeTree(PROGRAM);
            if (options.keepsShortcut !== true) world.removeTree(DESKTOP_LINK);
            world.uninstall = [];
            if (!world.run?.includes('keep')) {
              world.run = undefined;
              world.approved = undefined;
            }
          });
        }
        return { exitCode: 0, timedOut: false };
      }
      throw new Error(`unexpected run of ${file}`);
    },
    windows: async () => options.windows ?? [],
    // the page of the AIM that runs: the restart update's flaw `health` says what it answers (nothing, 503 for ever, 503 for `startingMs` first, another version)
    get: async (url, { timeoutMs }) => {
      const health = restartFlaws.health ?? {};
      world.gets.push({ url, timeoutMs, at: world.clock });
      world.firstGetAt ??= world.clock;
      if (health.silent) return undefined;
      if (health.migrating || (health.startingMs !== undefined && world.clock - world.firstGetAt < health.startingMs)) {
        return { status: 503, body: health.migrating ? '{"status":"migrating","schema":3,"expected":4}' : '{"status":"starting"}' };
      }
      return { status: 200, body: JSON.stringify({ status: 'ok', version: health.version ?? '1.19.18', schema: 4 }) };
    },
    feed: async (request) => {
      if (silent.feedFails) throw new Error('the feed could not listen');
      const feed = { ...request, url: 'http://127.0.0.1:5151', closed: false, startedAt: world.clock };
      world.feeds.push(feed);
      return {
        url: feed.url,
        close: async () => {
          feed.closed = true;
          feed.callsBeforeClose = world.calls.length; // how many calls (the ending of processes among them) were made before the feed was closed
        },
      };
    },
    start: async (file, args, request) => {
      startAim(file, args, request.env, request.cwd);
      return { pid: 600 };
    },
    state: {
      read: async () => world.stateData,
      write: async (data) => {
        world.stateWrites += 1;
        world.stateData = JSON.parse(JSON.stringify(data));
      },
      clear: async () => {
        world.stateData = undefined;
      },
    },
  };
  return { world, deps };
}

const MACHINE_KEYS = [...MACHINE_UNINSTALL_KEYS];
const lastLine = (world) => world.log.at(-1);
const joined = (world) => world.log.join('\n');

describe('the whole check', () => {
  it('passes for an installer that does what the check wants, says each step in one line, and leaves the PC as it found it', async () => {
    const { world, deps } = makeWorld();
    const code = await runInstallCheck(deps);
    assert.equal(code, 0, joined(world));
    assert.match(lastLine(world), /^install check PASSED in \d+ s$/);
    const text = joined(world);
    for (const part of [
      'install check: before: no AIM installed for this user',
      'install check: refusal: /allusers /S exited 2',
      'install check: zip: AIM-1.19.18-win-x64.zip holds the marker of each of the 5 optional tools (ffmpeg, rclone, restic, dnglab, hugin)',
      'install check: new install: the components page lists 10 lines',
      "install check: new install: description of 'ffmpeg'",
      'install check: new install: unticked dnglab, ticked Desktop shortcut',
      'install check: new install: the record holds the comment line and dnglab',
      `install check: new install: the Desktop shortcut line was ticked, so the shortcut is there (${DESKTOP_LINK})`,
      'install check: new install: the start entry is on',
      'install check: new install: per user',
      'install check: new install: EstimatedSize',
      'install check: AIM started: desktop.json says "startAtSignIn": true',
      'install check: AIM quit',
      'install check: upgrade: the components page lists 10 lines',
      'install check: upgrade: ticked dnglab',
      'install check: upgrade: the record holds the comment line alone',
      `install check: upgrade: the shortcut the earlier install made is still there: an update keeps it (${DESKTOP_LINK})`,
      'install check: upgrade: the start entry is gone',
      'install check: uninstall: the program folder, the uninstall entry, the desktop shortcut and the start entry are gone',
      'install check: cleanup: the data folder AIM made is removed',
    ]) {
      assert.ok(text.includes(part), `the log says '${part}':\n${text}`);
    }
    assert.ok(!world.files.has(lower(PROGRAM)) && !world.files.has(lower(DATA)), 'no program folder, no data folder');
    assert.deepEqual([world.uninstall, world.run, world.approved, world.processes], [[], undefined, undefined, []]);
    assert.ok(world.stateWrites >= 1 && world.stateData === undefined, 'the state the check keeps for a clean-up after a kill is written, and removed when the check ends clean');
  });

  it('removes what an earlier failed check left, says so, and goes on', async () => {
    const { world, deps } = makeWorld();
    world.put(`${PROGRAM}\\AIM.exe`, Buffer.alloc(10));
    world.put(UNINSTALLER, Buffer.alloc(10));
    world.put(`${DATA}\\desktop.json`, Buffer.from('{"startAtSignIn":true}'));
    world.uninstall = [{ keyName: 'old', values: [{ name: 'DisplayName', type: 'REG_SZ', data: 'AIM 1.19.17' }] }];
    world.run = `"${PROGRAM}\\AIM.exe" --hidden`;
    world.approved = '020000000000000000000000';
    world.processes.push({ pid: 77, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe`, sticky: true });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    const text = joined(world);
    assert.match(text, /install check: before: left from an earlier check, removed: the program folder/);
    assert.match(text, /left from an earlier check, removed: the uninstall entry HKCU\\.*\\old/);
    assert.match(text, /left from an earlier check, removed: the Run value/);
    assert.match(text, /left from an earlier check, removed: the data folder/);
    assert.match(text, /ended AIM\.exe pid 77/);
  });

  it('keeps what was in AIM\'s data folder before and removes only what the check made', async () => {
    const { world, deps } = makeWorld();
    world.put(`${DATA}\\mine.txt`, Buffer.from('keep'));
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.deepEqual(world.childrenOf(DATA), ['mine.txt']);
    assert.match(joined(world), /the data folder existed before: only what the check made is removed/);
  });

  it('fails at the record when the installer wrote it wrong, says the step, goes on to everything after it, lists every problem, and leaves the PC clean', async () => {
    const { world, deps } = makeWorld({ record: (leftOut) => Buffer.from(recordBytes(leftOut).toString('latin1').replaceAll('\r\n', '\n'), 'latin1') });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /^install check FAILED at step 'new install: the record': .*not CRLF.*\(and 5 more recorded, all listed above\)$/);
    const text = joined(world);
    assert.match(text, /install check: 6 problems were recorded:/);
    assert.match(text, /problem 1 of 6, at step 'new install: the record'/);
    assert.match(text, /problem 3 of 6, at step 'upgrade: the record'/);
    assert.match(text, /problem 4 of 6, at step 'silentUpdate: the record'/);
    assert.match(text, /problem 5 of 6, at step 'silentUpdate: the record and the tools' folders'/);
    assert.match(text, /problem 6 of 6, at step 'restartUpdate: the record and the tools' folders'/);
    assert.ok(text.includes('upgrade: the start entry is gone') && text.includes('uninstall: the program folder'), 'the run went on to the end');
    assert.ok(!world.files.has(lower(PROGRAM)) && !world.files.has(lower(DATA)), 'cleaned up');
    assert.deepEqual([world.uninstall, world.run, world.approved, world.processes], [[], undefined, undefined, []]);
  });
  it('fails at the files when a kept tool\'s folder is missing, and when the left-out one is still there', async () => {
    const missing = makeWorld({ afterInstall: (world, kind) => kind === 'new' && world.removeTree(`${TOOLS}\\hugin`) });
    assert.equal(await runInstallCheck(missing.deps), 1);
    assert.match(lastLine(missing.world), /step 'new install: the files': .*hugin's folder is not there/);
    const kept = makeWorld({ afterInstall: (world, kind) => kind === 'new' && world.put(`${TOOLS}\\dnglab\\dnglab.exe`, Buffer.alloc(5)) });
    assert.equal(await runInstallCheck(kept.deps), 1);
    assert.match(lastLine(kept.world), /dnglab's folder is still there/);
  });

  it('fails when the UAC prompt came up (consent.exe), when the installer was elevated, and when the installer was never seen', async () => {
    const consent = makeWorld({ consent: true });
    assert.equal(await runInstallCheck(consent.deps), 1);
    assert.match(lastLine(consent.world), /FAILED at step 'refusal': .*consent\.exe/);
    const elevated = makeWorld({ elevated: true });
    assert.equal(await runInstallCheck(elevated.deps), 1);
    assert.match(lastLine(elevated.world), /FAILED at step 'refusal': .*elevated/);
  });

  it('fails when /allusers is not refused: it exits 0 or installs something, and the clean-up removes it', async () => {
    const zero = makeWorld({ allUsersExit: 0, allUsersInstalls: true });
    assert.equal(await runInstallCheck(zero.deps), 1);
    assert.match(lastLine(zero.world), /FAILED at step 'refusal': .*exited 0.*installed something/);
    assert.ok(!zero.world.files.has(lower(PROGRAM)), 'what it installed is removed');
  });

  it('fails when AIM never writes its settings within the first start\'s three minutes, and still quits it and goes on', async () => {
    const { world, deps } = makeWorld({ neverWrites: true });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /FAILED at step 'new install: AIM started': desktop\.json is not there.*within 180 s/);
    assert.ok(world.clock >= 180_000);
    assert.deepEqual(world.processes, [], 'the AIM the check started is ended');
    assert.match(joined(world), /AIM quit: AIM\.exe --quit exited 0/);
    assert.match(joined(world), /upgrade: the record holds the comment line alone/);
  });
  it('fails when the settings say startAtSignIn is false (the app did not read the entry)', async () => {
    const { world, deps } = makeWorld({ settingsSignIn: false });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /step 'new install: AIM started': .*"startAtSignIn": false/);
  });

  it('fails when AIM.exe --quit exits non-zero, and when a process of AIM is left after it', async () => {
    const exit = makeWorld({ quitExit: 1 });
    assert.equal(await runInstallCheck(exit.deps), 1);
    assert.match(lastLine(exit.world), /step 'new install: AIM quit': .*exited 1/);
    const left = makeWorld({ quitLeaves: true });
    assert.equal(await runInstallCheck(left.deps), 1);
    assert.match(lastLine(left.world), /step 'new install: AIM quit': .*still running/);
    assert.match(joined(left.world), /ended AIM\.exe pid 500/);
  });

  it('fails at the upgrade when the start entry is still there, and when the dnglab folder did not come back', async () => {
    const entry = makeWorld({ afterInstall: (world, kind) => kind === 'upgrade' && Object.assign(world, { run: `"${PROGRAM}\\AIM.exe" --hidden`, approved: '020000000000000000000000' }) });
    assert.equal(await runInstallCheck(entry.deps), 1);
    assert.match(lastLine(entry.world), /step 'upgrade: the start entry': .*Run value .* is still there/);
    const folder = makeWorld({ afterInstall: (world, kind) => kind === 'upgrade' && world.removeTree(`${TOOLS}\\dnglab`) });
    assert.equal(await runInstallCheck(folder.deps), 1);
    assert.match(lastLine(folder.world), /step 'upgrade: the files': .*dnglab's folder is not there/);
  });

  it('fails at the new install when the shortcut was not made although its line was ticked, at the upgrade when the update lost it, and at the uninstall when it stays (the clean-up removes it)', async () => {
    const none = makeWorld({ afterInstall: (world, kind) => kind === 'new' && world.removeTree(DESKTOP_LINK) });
    assert.equal(await runInstallCheck(none.deps), 1);
    assert.match(joined(none.world), /PROBLEM at step 'new install: the desktop shortcut': the desktop shortcut .*AIM\.lnk\)? is not there/);
    const lost = makeWorld({ afterInstall: (world, kind) => kind === 'upgrade' && world.removeTree(DESKTOP_LINK) });
    assert.equal(await runInstallCheck(lost.deps), 1);
    assert.match(lastLine(lost.world), /step 'upgrade: the desktop shortcut': the desktop shortcut .*AIM\.lnk\)? is not there/);
    const stays = makeWorld({ keepsShortcut: true });
    assert.equal(await runInstallCheck(stays.deps), 1);
    assert.match(lastLine(stays.world), /FAILED at step 'uninstall': the desktop shortcut .*AIM\.lnk\)? is there/);
    assert.ok(!stays.world.files.has(lower(DESKTOP_LINK)), 'removed by the clean-up');
    assert.match(joined(stays.world), /cleanup: removed the desktop shortcut/);
  });

  it('fails at the new install when the page opens with the Desktop shortcut line ticked, and when the upgrade opens with it unticked although the shortcut is there', async () => {
    const ticked = makeWorld({ driveText: (kind, lines) => (kind === 'new' ? lines.map((line) => (line[0] === 'tree' && line[1] === 'before' && line[4] === 'Desktop shortcut' ? ['tree', 'before', line[2], 2, line[4]] : line)) : lines) });
    assert.equal(await runInstallCheck(ticked.deps), 1);
    assert.match(joined(ticked.world), /new install: the drive': on the components page before the click: 'Desktop shortcut' is ticked, should be unticked/);
    const unticked = makeWorld({ driveText: (kind, lines) => (kind === 'upgrade' ? lines.map((line) => (line[0] === 'tree' && line[1] === 'before' && line[4] === 'Desktop shortcut' ? ['tree', 'before', line[2], 1, line[4]] : line)) : lines) });
    assert.equal(await runInstallCheck(unticked.deps), 1);
    assert.match(joined(unticked.world), /upgrade: the drive': on the components page before the click: 'Desktop shortcut' is unticked, should be ticked/);
  });

  it('removes a desktop shortcut an earlier failed check left, says so, and goes on', async () => {
    const { world, deps } = makeWorld();
    world.put(DESKTOP_LINK, Buffer.alloc(20));
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), new RegExp(`before: left from an earlier check, removed: the desktop shortcut \\(${DESKTOP_LINK.replaceAll('\\', '\\\\')}\\) is there`));
  });

  it('fails at the zip step, and goes on, when a tool is missing from the zip or the zip is not there', async () => {
    const missing = makeWorld({ zipEntries: zipMarkers(['ffmpeg', 'rclone', 'restic', 'dnglab']) });
    assert.equal(await runInstallCheck(missing.deps), 1);
    assert.ok(lastLine(missing.world).includes(`FAILED at step 'zip': ${path.win32.basename(ZIP)} does not hold ${zipMarkerOf('hugin')}: the tool hugin was left out of the zip`), lastLine(missing.world));
    assert.match(joined(missing.world), /new install: the components page lists 10 lines/, 'the check went on to the install');
    const gone = makeWorld({ zipEntries: null });
    assert.equal(await runInstallCheck(gone.deps), 1);
    assert.ok(lastLine(gone.world).includes(`FAILED at step 'zip': ${path.win32.basename(ZIP)} is not there`), lastLine(gone.world));
  });

  it('skips the zip step when it is given no zip (the clean-up\'s dependencies have none)', async () => {
    const { world, deps } = makeWorld();
    delete deps.zipFile;
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.doesNotMatch(joined(world), /install check: zip:/);
  });

  it('fails at the upgrade when an AIM process runs although Run AIM was unticked', async () => {
    const { world, deps } = makeWorld({ afterInstall: (w, kind) => kind === 'upgrade' && w.processes.push({ pid: 600, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` }) });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /step 'upgrade: no AIM runs': .*AIM\.exe pid 600/);
  });

  it('fails at the uninstall when the folder is still there after the bound, and the clean-up then removes it', async () => {
    const { world, deps } = makeWorld({ uninstallDoesNothing: true });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /FAILED at step 'uninstall': .*program folder.*is there/);
    assert.ok(!world.files.has(lower(PROGRAM)), 'removed by the clean-up');
    assert.deepEqual(world.uninstall, []);
  });

  it('fails when EstimatedSize is far from the folder\'s size', async () => {
    const { world, deps } = makeWorld({ sizeFactor: 2 });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /step 'new install: EstimatedSize': .*more than 5 percent/);
  });

  it('fails with the drive\'s error, the open windows and the drive\'s dump when the script stopped', async () => {
    const { world, deps } = makeWorld({
      driveFails: () => true,
      driveText: () => [['started', 1], ['error', 'the installer\'s finish page did not appear within 1010 seconds (the window showed: AIM Setup: Installing; the installer\'s process (pid 9000) still runs) (WaitForPage)'], ['dump', 'window', 5, '#32770', 'AIM Setup: Installing'], ['dump', 'control', 'Button', 'Cancel', 'checked=', 'enabled=1']],
      windows: [{ hwnd: 5, pid: 9000, name: 'AIM-1.19.18-win-x64-setup.exe', className: '#32770', title: 'AIM Setup: Installing' }, { hwnd: 6, pid: 1, name: 'explorer.exe', className: 'Shell_TrayWnd', title: '' }],
    });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /FAILED at step 'new install: the drive': the drive script stopped: the installer's finish page did not appear within 1010 seconds/);
    const text = joined(world);
    assert.ok(text.includes("install check: open window: 'AIM Setup: Installing' (AIM-1.19.18-win-x64-setup.exe pid 9000, class #32770)"), text);
    assert.ok(!text.includes('explorer.exe'), 'only the windows of the check\'s programs');
    assert.match(text, /install check: drive dump: window\t5\t#32770\tAIM Setup: Installing/);
    assert.match(text, /drive dump: control\tButton\tCancel/);
  });

  it('closes the installer\'s windows and ends the installer\'s own processes in the clean-up, whatever happened', async () => {
    const { world, deps } = makeWorld({ driveFails: () => true, driveText: () => [['error', 'boom']] });
    world.stray = { pid: 321, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER };
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.calls.includes('close windows'));
    assert.ok(world.calls.includes('end 321'));
    assert.ok(joined(world).includes('cleanup: ended AIM-1.19.18-win-x64-setup.exe pid 321 (the installer the check started)'));
  });

  it('fails when the clean-up cannot leave the PC clean, and says what is left', async () => {
    const { world, deps } = makeWorld();
    const remove = deps.fs.remove;
    deps.fs.remove = async (p) => {
      if (lower(p) === lower(DATA)) throw new Error('EBUSY');
      return remove(p);
    };
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /FAILED at step 'cleanup': .*data folder/);
    assert.deepEqual(world.stateData?.dataBefore, null, 'a clean-up that failed keeps its state, so `--clean` can try again');
  });
});

describe('the whole check: the silent update', () => {
  const NEXT_READY = 'aim: update: 1.19.19 is ready';

  /** A whole run over a world where `silent` says what the update does wrong, and its log. */
  async function runWith(silent, more = {}) {
    const { world, deps } = makeWorld({ ...more, silent });
    const code = await runInstallCheck(deps);
    return { world, code, text: joined(world) };
  }
  const problemAt = (text, step) => text.split('\n').filter((line) => line.startsWith(`install check: PROBLEM at step '${step}': `)).join('\n');

  it('goes after the upgrade and before the uninstall, step by step, and every one passes', async () => {
    const { world, code, text } = await runWith({});
    assert.equal(code, 0, text);
    const at = (part) => text.indexOf(part);
    const order = [
      'install check: upgrade: the start entry is gone',
      'install check: silentUpdate: no AIM installer or uninstaller is running',
      'install check: silentUpdate: the components page lists 10 lines',
      'install check: silentUpdate: unticked ffmpeg, ticked Desktop shortcut',
      'install check: silentUpdate: AIM.exe is there',
      'install check: silentUpdate: the record holds the comment line and ffmpeg',
      `install check: silentUpdate: the Desktop shortcut line was ticked, so the shortcut is there (${DESKTOP_LINK})`,
      'install check: silentUpdate: the start entry is on',
      'install check: silentUpdate: the start entry is switched off as Task Manager does',
      'install check: silentUpdate: the feed is up',
      `install check: silentUpdate: ${NEXT_READY}`,
      'install check: silentUpdate: AIM ended by itself',
      'install check: silentUpdate: the installer started from the updater\'s cache folder',
      'install check: silentUpdate: the installer ended',
      'install check: silentUpdate: the record and the tools\' folders are as they were',
      'install check: silentUpdate: the desktop shortcut is there',
      'install check: silentUpdate: the Run value and the approval are as they were',
      'install check: silentUpdate: no installer window showed',
      'install check: silentUpdate: no AIM runs',
      'install check: silentUpdate: DisplayVersion is 1.19.18',
      'install check: silentUpdate: the install ran',
      'install check: restartUpdate: no AIM installer or uninstaller is running',
      'install check: restartUpdate: the choices are recorded',
      'install check: restartUpdate: the feed is up',
      'install check: restartUpdate: aim: update: 1.19.19 is ready',
      'install check: restartUpdate: AIM said it is restarting to install and ended',
      'install check: restartUpdate: the installer started from the updater\'s cache folder',
      'install check: restartUpdate: the installer ended',
      'install check: restartUpdate: AIM is back',
      'install check: restartUpdate: the record and the tools\' folders are as they were',
      'install check: restartUpdate: the desktop shortcut is there',
      'install check: restartUpdate: the Run value and the approval are as they were',
      'install check: restartUpdate: no installer window showed',
      'install check: restartUpdate: the installer ran silent and forced',
      'install check: restartUpdate: AIM was started by the installer once',
      'install check: restartUpdate: one AIM runs',
      'install check: restartUpdate: the page answers',
      'install check: restartUpdate: DisplayVersion is 1.19.18',
      'install check: restartUpdate: the install ran',
      'install check: restartUpdate: AIM quit',
      'install check: uninstall: the program folder',
    ];
    let last = -1;
    for (const part of order) {
      const index = at(part);
      assert.ok(index > last, `'${part}' comes after the one before it:\n${text}`);
      last = index;
    }
    assert.deepEqual([world.run, world.approved], [undefined, undefined], 'the uninstall removed both values');
  });

  it('feeds AIM the installer the lane built, as the next patch of its own version, and starts AIM hidden with the feed and the test switch added to the environment', async () => {
    const { world, code, text } = await runWith({});
    assert.equal(code, 0, text);
    const feed = { file: INSTALLER, version: '1.19.18', updateFileName: 'latest.yml', updateFile: String.raw`C:\ws\aim\dist\desktop\latest.yml` };
    assert.deepEqual(world.feeds.map(({ file, version, updateFileName, updateFile }) => ({ file, version, updateFileName, updateFile })), [feed, feed], 'one feed for each update, with the update file the packager wrote beside the installer');
    assert.equal(world.started.length, 2);
    assert.deepEqual(world.started[0], { file: `${PROGRAM}\\AIM.exe`, args: ['--hidden'], env: { AIM_UPDATE_FEED: 'http://127.0.0.1:5151', AIM_UPDATE_TEST_ACT: 'quit' }, cwd: PROGRAM });
    assert.deepEqual(world.started[1], { file: `${PROGRAM}\\AIM.exe`, args: ['--hidden'], env: { AIM_UPDATE_FEED: 'http://127.0.0.1:5151', AIM_UPDATE_TEST_ACT: '1' }, cwd: PROGRAM }, 'the second update restarts to install');
    assert.deepEqual(world.feeds.map((one) => one.closed), [true, true], 'each feed is closed when its phase ends');
  });

  it('drives the set-up as the plan says: ffmpeg unticked, the shortcut ticked, no Run AIM, the sign-in box ticked', async () => {
    const { world, code, text } = await runWith({});
    assert.equal(code, 0, text);
    const drives = world.driveStarts;
    assert.equal(drives.length, 3, 'the new install, the upgrade and the silent update\'s set-up');
    assert.deepEqual(drives[2].args.slice(5), ['untick=ffmpeg', 'tick=Desktop shortcut', 'run=off', 'signin=on']);
    assert.equal(drives[2].kind, 'silentUpdate');
  });

  it('switches the start entry off once, with 12 bytes (03 00 00 00 and a FILETIME), before AIM starts, and the update leaves them as they are', async () => {
    const { world, code, text } = await runWith({});
    assert.equal(code, 0, text);
    assert.equal(world.approvedWrites.length, 1);
    assert.match(world.approvedWrites[0], /^03000000[0-9A-F]{16}$/);
    assert.ok(text.includes(`the start entry is switched off as Task Manager does: StartupApproved ${world.approvedWrites[0]}`), text);
  });

  it('watches the windows of the installer from before AIM starts until the installer has ended, then stops the watch', async () => {
    const { world, code, text } = await runWith({});
    assert.equal(code, 0, text);
    assert.equal(world.watches.length, 2, 'one watch for each update');
    assert.deepEqual(world.watches.map((watch) => watch.seconds), [String(WATCH_SECONDS), String(RESTART_WATCH_SECONDS)], 'each with the limit of its own phase');
    for (const watch of world.watches) {
      assert.equal(watch.startedBeforeAim, true, 'the watch is running before AIM starts, so nothing is missed');
      assert.equal(watch.exe, 'AIM-1.19.18-win-x64-setup.exe,old-uninstaller.exe,Au_.exe,Uninstall AIM.exe');
    }
    assert.equal(world.watchDone, undefined, 'the watch was stopped by the stop file');
    assert.ok(world.files.has(lower(`${WORK}\\install-check-watch-stop.txt`)));
  });

  it('judges the install by the log of this run only: a ready line left by an earlier start is not this one', async () => {
    const { world, deps } = makeWorld({ silent: { neverReady: true } });
    world.shellLog(NEXT_READY);
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(problemAt(joined(world), 'silentUpdate: the update'), /never said '1\.19\.19 is ready'/);
  });

  it('judges what the update said by the log of this run only: an update line left by an earlier start is not this one', async () => {
    const { world, deps } = makeWorld({ silent: { neverReady: true } });
    world.shellLog('aim: update: downloading 1.19.19: 50 %');
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(problemAt(joined(world), 'silentUpdate: the update').endsWith('; it wrote no line about the update'), problemAt(joined(world), 'silentUpdate: the update'));
  });

  it('names the left-out tool\'s folder when it came back, and the record when it was written wrong', async () => {
    const back = await runWith({ bringsToolBack: true });
    assert.match(problemAt(back.text, "silentUpdate: the record and the tools' folders"), /ffmpeg's folder is still there, it was left out/);
    const wrong = await runWith({ wrongRecord: true });
    assert.match(problemAt(wrong.text, "silentUpdate: the record and the tools' folders"), /left-out-at-install\.txt holds/);
  });

  it('names the shortcut when the update dropped it', async () => {
    const { code, text } = await runWith({ dropsShortcut: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'silentUpdate: the desktop shortcut'), /the desktop shortcut .*AIM\.lnk is not there/);
  });

  it('names the Run value when the update changed it, and the approval when the update reset it', async () => {
    const run = await runWith({ changesRun: true });
    assert.match(problemAt(run.text, 'silentUpdate: the Run value and the approval'), /the Run value .* changed/);
    const approval = await runWith({ resetsApproval: true });
    assert.match(problemAt(approval.text, 'silentUpdate: the Run value and the approval'), /the StartupApproved value .* changed: it was 03000000/);
  });

  it('names an installer window that showed, with the program and the title', async () => {
    const { code, text } = await runWith({ windowShown: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'silentUpdate: no installer window'), /an installer window showed: AIM-[\d.]+-[a-z0-9-]+-setup\.exe \(class #32770, 'AIM Setup'\)/);
  });

  it('names a watch that did not run, since a silent run is only proved by what it saw', async () => {
    const { code, text } = await runWith({ noWatch: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'silentUpdate: no installer window'), /the window watch did not run/);
  });

  it('names a watch that died half-way (it wrote its first line and an error, no last line, and exited 1), and one that ran past its bound', async () => {
    const died = await runWith({ watchDies: true });
    assert.equal(died.code, 1);
    const problem = problemAt(died.text, 'silentUpdate: no installer window');
    assert.match(problem, /the window watch stopped before the update ended: its result has no unwatched line/);
    assert.match(problem, /the window watch exited 1/);
    assert.match(problem, /the watch said: the watch died/);
    const late = await runWith({ watchTimesOut: true });
    assert.match(problemAt(late.text, 'silentUpdate: no installer window'), /the window watch did not finish within its bound/);
  });

  it('names a watch whose run failed outright (AutoHotkey could not be started) in words of its own, not as an exit of null', async () => {
    const { code, text } = await runWith({ watchRejects: true });
    assert.equal(code, 1);
    const problem = problemAt(text, 'silentUpdate: no installer window');
    assert.match(problem, /the window watch could not be run or waited for: AutoHotkey could not be started/);
    assert.doesNotMatch(text, /exited null/);
    assert.match(text, /silentUpdate: the window watch could not be run or waited for \(AutoHotkey could not be started\)/);
  });

  it('names a watch that reached its own limit before the update ended, since what showed after that is not known', async () => {
    const { code, text } = await runWith({ watchLimit: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'silentUpdate: no installer window'), new RegExp(`the window watch reached its own limit of ${WATCH_SECONDS} s before the update ended`));
  });

  it('names an AIM that runs after the update (nothing starts it: there is no --force-run), once the settle time has gone by', async () => {
    const { code, text } = await runWith({ startsAim: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'silentUpdate: no AIM runs'), /AIM\.exe pid 700 is running from the program folder after the update/);
  });

  it('names the installed version when it is not the build\'s', async () => {
    const { code, text } = await runWith({ wrongVersion: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'silentUpdate: the installed version'), /DisplayVersion is 1\.19\.17, not 1\.19\.18/);
  });

  it('names an install that did not run, whichever proof is missing: no installer process, no log line, a record nobody wrote', async () => {
    const unseen = await runWith({ installerUnseen: true });
    assert.match(problemAt(unseen.text, 'silentUpdate: the update'), /the installer was not started from the updater's cache folder within 15 s/);
    assert.match(problemAt(unseen.text, 'silentUpdate: the install ran'), /the install did not run: the installer was never seen running from the updater's cache folder/);
    const noLine = await runWith({ noInstallingLine: true });
    assert.equal(noLine.code, 1);
    assert.match(problemAt(noLine.text, 'silentUpdate: the install ran'), /the install did not run: AIM's shell log has no 'aim: update: installing 1\.19\.19' line/);
    const stale = await runWith({ recordNotRewritten: true });
    assert.equal(stale.code, 1);
    assert.match(problemAt(stale.text, 'silentUpdate: the install ran'), /the install did not run: left-out-at-install\.txt was not written after the update began/);
  });

  it('names an update that installed nothing at all: every unchanged fact would hold, and the failure says the install did not run', async () => {
    const { code, text } = await runWith({ noInstall: true, noInstallingLine: true });
    assert.equal(code, 1);
    assert.equal(problemAt(text, "silentUpdate: the record and the tools' folders"), '', 'the facts that would hold anyway pass');
    assert.match(problemAt(text, 'silentUpdate: the install ran'), /shell log has no .*installing.*; left-out-at-install\.txt was not written after the update began/);
  });

  it('names an update that never became ready, within 120 s, says it wrote no line about the update, and goes on to say the install did not run; the feed is closed and the watch stopped', async () => {
    const { world, code, text } = await runWith({ neverReady: true });
    assert.equal(code, 1);
    assert.equal(
      problemAt(text, 'silentUpdate: the update'),
      "install check: PROBLEM at step 'silentUpdate: the update': AIM never said '1.19.19 is ready' in its shell log within 120 s of starting with the feed; it wrote no line about the update",
    );
    assert.match(problemAt(text, 'silentUpdate: the install ran'), /the install did not run/);
    assert.equal(world.feeds[0].closed, true);
    assert.equal(world.watchDone, undefined, 'the watch was stopped, whatever happened');
  });

  it('says how far the update got when it never became ready: the last line AIM wrote about it', async () => {
    const { text } = await runWith({ neverReady: true, updateLine: 'aim: update: downloading 1.19.19: 90 %' });
    assert.ok(
      problemAt(text, 'silentUpdate: the update').endsWith("within 120 s of starting with the feed; its last line about the update: '2026-12-23T10:00:00.000Z aim: update: downloading 1.19.19: 90 %'"),
      problemAt(text, 'silentUpdate: the update'),
    );
  });

  it('says what the wait\'s last look saw, and not a ready line that came after it: the failure and its words come from one read of the log', async () => {
    const { text } = await runWith({ neverReady: true, updateLine: 'aim: update: downloading 1.19.19: 90 %', readyAfterLastLook: true });
    const problem = problemAt(text, 'silentUpdate: the update');
    assert.ok(
      problem.endsWith("within 120 s of starting with the feed; its last line about the update: '2026-12-23T10:00:00.000Z aim: update: downloading 1.19.19: 90 %'"),
      problem,
    );
    assert.ok(!problem.slice(problem.indexOf('its last line about the update:')).includes("is ready'"), 'the late ready line is not quoted');
    assert.match(text, /silentUpdate: ended AIM\.exe pid 600 \(the AIM whose update was not ready in time\)/);
  });

  it('ends the AIM whose update was not ready in time, before the problem is told, before the feed is closed and before the restart update starts its own', async () => {
    const { world, text } = await runWith({ neverReady: true });
    const endedShell = text.indexOf('silentUpdate: ended AIM.exe pid 600 (the AIM whose update was not ready in time)');
    const endedServer = text.indexOf('silentUpdate: ended node.exe pid 601 (the AIM whose update was not ready in time)');
    assert.ok(endedShell > 0 && endedServer > endedShell, text);
    assert.ok(endedServer < text.indexOf("PROBLEM at step 'silentUpdate: the update'"), 'the AIM is ended, then the wait fails');
    assert.ok(endedServer < text.indexOf('restartUpdate:'), 'the restart update does not meet the silent update\'s AIM');
    assert.deepEqual(world.calls.filter((call) => call.startsWith('end 60')).slice(0, 2), ['end 600', 'end 601']);
    assert.ok(world.feeds[0].closed, 'the feed is closed');
    assert.ok(world.calls.indexOf('end 601') < world.feeds[0].callsBeforeClose, 'the feed is closed after the AIM is ended: its end cuts the connection of a download that is still going');
  });

  it('says a process list that cannot be read at that look in one line, and the problem is still the update that was not ready', async () => {
    const { text } = await runWith({ neverReady: true, listFailsAfterStart: true });
    assert.match(text, /silentUpdate: the AIM whose update was not ready in time could not be looked for \(the process list could not be read\)/);
    assert.doesNotMatch(text, /silentUpdate: ended AIM\.exe pid 600 \(the AIM whose update was not ready in time\)/);
    assert.match(problemAt(text, 'silentUpdate: the update'), /AIM never said '1\.19\.19 is ready' in its shell log within 120 s of starting with the feed; it wrote no line about the update$/);
  });

  it('lets a slow update pass: AIM says its update is ready 100 s after it started, and the check goes on as for a fast one', async () => {
    const { code, text } = await runWith({ readyAfterMs: 100_000 });
    assert.equal(code, 0, text);
    assert.match(text, /silentUpdate: aim: update: 1\.19\.19 is ready \(in the shell log, 10\d\.\d s after AIM started\)/);
  });

  it('lets a slow agent pass: an installer that ends 1000 s after it was first looked for', async () => {
    const { code, text } = await runWith({ installMs: 1_000_000 });
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /the installer was still running/);
  });

  it('lets a slow agent pass: an AIM that ends by itself 50 s after its update was ready', async () => {
    const { code, text } = await runWith({ stopAfterMs: 50_000 });
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /did not end by itself/);
  });

  it('names an AIM that did not end by itself within the bound, and an installer that never started or never ended', async () => {
    const stays = await runWith({ aimStays: true });
    assert.match(problemAt(stays.text, 'silentUpdate: the update'), /AIM did not end by itself within 60 s of saying its update is ready/);
    const endedAt = stays.text.indexOf('silentUpdate: ended AIM.exe pid 600');
    assert.ok(endedAt > 0 && endedAt < stays.text.indexOf('install check: uninstall:'), 'the AIM that stayed is ended by its pid at once, with its update armed, not left to the uninstall step');
    assert.match(stays.text, /silentUpdate: ended node\.exe pid 601 \(the AIM that did not end by itself\)/);
    const never = await runWith({ installerNeverStarts: true });
    assert.match(problemAt(never.text, 'silentUpdate: the update'), /the installer was not started from the updater's cache folder within 15 s/);
    const hangs = await runWith({ installerNeverEnds: true });
    assert.match(problemAt(hangs.text, 'silentUpdate: the update'), /the installer was still running 1210 s after it started/);
    assert.deepEqual(hangs.world.processes.filter((process) => process.pid === UPDATER_INSTALLER.pid), [], 'the installer the check waited for in vain is ended');
  });

  it('records a feed that could not start and an AIM that could not start, each as the update\'s failure, and still goes on to the uninstall and the clean-up', async () => {
    const feed = await runWith({ feedFails: true });
    assert.equal(feed.code, 1);
    assert.match(problemAt(feed.text, 'silentUpdate: the update'), /the feed could not listen/);
    assert.match(feed.text, /install check: uninstall: the program folder/);
    const start = await runWith({ startFails: true });
    assert.match(problemAt(start.text, 'silentUpdate: the update'), /the program could not be started/);
    assert.equal(start.world.feeds[0].closed, true);
    assert.equal(start.world.watchDone, undefined);
  });

  it('is left out of the run when an earlier phase stopped the check, and the clean-up still removes everything', async () => {
    const { world, deps } = makeWorld({ driveFails: (kind) => kind === 'new' });
    assert.equal(await runInstallCheck(deps), 1);
    assert.equal(world.feeds.length, 0);
    assert.equal(world.started.length, 0);
  });

  it('ends the installer the updater started and removes its cache folder when the update\'s waits throw (a process list that fails is no CheckFailure), and says so', async () => {
    const { world, code, text } = await runWith({ listFailsOnce: true, installerNeverEnds: true });
    assert.equal(code, 1);
    assert.match(text, /FAILED at step 'silentUpdate: the update': the process list could not be read/);
    assert.deepEqual(world.processes.filter((process) => process.pid === UPDATER_INSTALLER.pid), [], text);
    assert.match(text, /install check: cleanup: ended AIM-[\d.]+-[a-z0-9-]+-setup\.exe pid 9100 \(the installer the updater started\)/);
    assert.ok(!world.files.has(lower(UPDATER_CACHE)), 'the updater\'s cache folder is gone');
    assert.match(text, new RegExp(`install check: cleanup: removed the updater's cache folder \\(${UPDATER_CACHE.replaceAll('\\', '\\\\')}\\)`));
  });

  it('removes the updater\'s cache folder when the update downloaded its installer and no installer was ever seen running, and nothing beside it', async () => {
    const { world, code, text } = await runWith({ installerUnseen: true }, { keep: NOT_THE_CACHE });
    assert.equal(code, 1);
    assert.ok(world.files.has(lower(UPDATER_PENDING)) === false, text);
    assert.ok(!world.files.has(lower(UPDATER_CACHE)), text);
    for (const kept of NOT_THE_CACHE) assert.ok(world.files.has(lower(kept)), `${kept} is none of the cache folder's`);
    assert.match(text, /cleanup: removed the updater's cache folder/);
  });

  it('removes the updater\'s cache folder after a good run too (one installer of several hundred MB is left there by every update)', async () => {
    const { world, code, text } = await runWith({});
    assert.equal(code, 0, text);
    assert.ok(!world.files.has(lower(UPDATER_CACHE)), text);
  });

  it('leaves the PC clean after the update, whatever it did: no program, no entry, no AIM, the watch ended', async () => {
    const { world, text } = await runWith({ aimStays: true, installerNeverStarts: true });
    assert.ok(!world.files.has(lower(PROGRAM)) && !world.files.has(lower(DATA)), text);
    assert.deepEqual([world.uninstall, world.run, world.approved, world.processes], [[], undefined, undefined, []]);
  });
});

describe('the whole check: the restart update', () => {
  /** A whole run over a world where `restart` says what the restart update does wrong (and `more` the world's other options). */
  async function runWith(restart, more = {}) {
    const { world, deps } = makeWorld({ ...more, restart });
    const code = await runInstallCheck(deps);
    return { world, code, text: joined(world) };
  }
  const problemAt = (text, step) => text.split('\n').filter((line) => line.startsWith(`install check: PROBLEM at step '${step}': `)).join('\n');
  /** Every line the fake AIM wrote to its shell log (the uninstall removes the file). */
  const shellLogOf = (world) => world.shellLines.join('\n');

  it('starts AIM again with the feed and the switch that restarts it, after the silent update and before the uninstall, and the installer is run silent and forced', async () => {
    const { world, code, text } = await runWith({});
    assert.equal(code, 0, text);
    assert.match(shellLogOf(world), /updater: Executing: .* with args: --updated,\/S,--force-run$/m);
    assert.equal(world.shellLines.filter((line) => line.endsWith('started by the installer after an update')).length, 1);
  });

  it('judges the second update by its own part of the shell log: the lines of the first update are not this one\'s', async () => {
    const { code, text } = await runWith({ noRestartingLine: true, noExecutingLine: true, noUpdatedLine: true, noInstallingLine: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'restartUpdate: the update'), /AIM ended, but its shell log has no 'restarting to install 1\.19\.19' line/);
    assert.match(problemAt(text, 'restartUpdate: the installer ran silent and forced'), /no 'Executing:' line/);
    assert.match(problemAt(text, 'restartUpdate: the install ran'), /no 'aim: update: installing 1\.19\.19 and starting it' line/, 'the first update\'s installing line is not this one\'s');
  });

  it('names an installer that was not run silently, one that was not told to start AIM after, and a log that does not say how it ran', async () => {
    const loud = await runWith({ notSilent: true });
    assert.equal(loud.code, 1);
    assert.match(problemAt(loud.text, 'restartUpdate: the installer ran silent and forced'), /not run silently: its arguments are --updated,--force-run, with no \/S/);
    const quiet = await runWith({ notForced: true });
    assert.match(problemAt(quiet.text, 'restartUpdate: the installer ran silent and forced'), /not told to start AIM after the install: its arguments are --updated,\/S, with no --force-run/);
    const unsaid = await runWith({ noExecutingLine: true });
    assert.match(problemAt(unsaid.text, 'restartUpdate: the installer ran silent and forced'), /the shell log has no 'Executing:' line of the updater/);
  });

  it('names a restart that was not started by the installer, and one started twice', async () => {
    const none = await runWith({ noUpdatedLine: true });
    assert.equal(none.code, 1);
    assert.match(problemAt(none.text, 'restartUpdate: AIM was started by the installer once'), /no 'started by the installer after an update' line: no AIM was started with --updated/);
    const twice = await runWith({ updatedLineTwice: true });
    assert.match(problemAt(twice.text, 'restartUpdate: AIM was started by the installer once'), /says 'started by the installer after an update' 2 times: more than one AIM was started with --updated/);
  });

  it('names two AIMs, with both process ids: a renderer of the one is not a second', async () => {
    const { code, text } = await runWith({ twoAims: true });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'restartUpdate: one AIM runs'), /2 AIMs run from the program folder: AIM\.exe pid 800, AIM\.exe pid 810/);
    assert.equal(problemAt((await runWith({})).text, 'restartUpdate: one AIM runs'), '', 'AIM and its renderer, its server, are one AIM');
  });

  it('asks the restarted AIM\'s page, at the port its settings file says, until it answers 200 with the build\'s version', async () => {
    const good = await runWith({});
    assert.equal(good.code, 0, good.text);
    assert.match(good.text, /restartUpdate: the page answers: http:\/\/127\.0\.0\.1:8000\/api\/health said 200 with version 1\.19\.18/);
    assert.deepEqual([...new Set(good.world.gets.map((get) => get.url))], ['http://127.0.0.1:8000/api/health'], 'the default port: the settings file of the check says 8000');
    assert.ok(good.world.gets.every((get) => get.timeoutMs > 0 && get.timeoutMs <= BOUNDS.pageGet * 1000), 'each look is cut at its own bound');
    const stepped = await runWith({ ports: { webPort: 8123, workerPort: 8124 } });
    assert.equal(stepped.code, 0, stepped.text);
    assert.deepEqual([...new Set(stepped.world.gets.map((get) => get.url))], ['http://127.0.0.1:8123/api/health'], 'the pair the app wrote after stepping around a port in use');
    const same = await runWith({ ports: { webPort: 8123, workerPort: 8123 } });
    assert.deepEqual([...new Set(same.world.gets.map((get) => get.url))], ['http://127.0.0.1:8000/api/health'], 'a pair that is not two different ports is read as the app reads it: the default');
  });

  it('names the step and the last answer when the page answers 503 for ever, when it never answers, and when it answers with another version', async () => {
    const starting = await runWith({ health: { startingMs: Infinity } });
    assert.equal(starting.code, 1);
    assert.match(problemAt(starting.text, 'restartUpdate: the page answers'), /the page at http:\/\/127\.0\.0\.1:8000\/api\/health did not answer 200 with version 1\.19\.18 within 180 s of AIM's return: the last answer was 503 \{"status":"starting"\}/);
    assert.ok(starting.world.gets.length > 10, 'it asked again and again, not once');
    const migrating = await runWith({ health: { migrating: true } });
    assert.match(problemAt(migrating.text, 'restartUpdate: the page answers'), /the last answer was 503 \{"status":"migrating"/);
    const silent = await runWith({ health: { silent: true } });
    assert.match(problemAt(silent.text, 'restartUpdate: the page answers'), /nothing answered/);
    const wrong = await runWith({ health: { version: '1.19.17' } });
    assert.match(problemAt(wrong.text, 'restartUpdate: the page answers'), /its version is 1\.19\.17, not 1\.19\.18/);
    for (const failed of [starting, migrating, silent, wrong]) assert.equal(problemAt(failed.text, 'restartUpdate: AIM quits'), '', 'the check goes on: AIM is still quit');
  });

  it('lets a page that is starting for 60 seconds pass: it is asked again within the first start\'s bound', async () => {
    const { code, text } = await runWith({ health: { startingMs: 60_000 } });
    assert.equal(code, 0, text);
  });

  it('reads the web port as the app does: the pair is used only when both are ports from 1024 up, and different', () => {
    assert.equal(webPortOf(undefined), 8000);
    assert.equal(webPortOf('{'), 8000);
    assert.equal(webPortOf('[]'), 8000);
    assert.equal(webPortOf('{"webPort":8123,"workerPort":8124}'), 8123);
    assert.equal(webPortOf('{"webPort":8123}'), 8000, 'no worker port: the pair is not valid');
    assert.equal(webPortOf('{"webPort":8123,"workerPort":8123}'), 8000);
    assert.equal(webPortOf('{"webPort":80,"workerPort":8124}'), 8000);
    assert.equal(webPortOf('{"webPort":65536,"workerPort":8124}'), 8000);
    assert.equal(webPortOf('{"webPort":"8123","workerPort":8124}'), 8000);
    assert.equal(webPortOf('{"webPort":8123.5,"workerPort":8124}'), 8000);
    assert.equal(webPortOf('{"webPort":65535,"workerPort":1024}'), 65_535);
  });

  it('judges an answer: 200, "ok" and the build\'s version, and says what it saw otherwise', () => {
    const body = (value) => JSON.stringify(value);
    assert.deepEqual(healthProblems({ status: 200, body: body({ status: 'ok', version: '1.19.18', schema: 4 }) }, '1.19.18'), []);
    assert.match(healthProblems(undefined, '1.19.18')[0], /nothing answered/);
    assert.match(healthProblems({ status: 503, body: body({ status: 'starting' }) }, '1.19.18')[0], /the last answer was 503 \{"status":"starting"\}/);
    assert.match(healthProblems({ status: 200, body: 'not json' }, '1.19.18')[0], /the last answer was 200 not json/);
    assert.match(healthProblems({ status: 200, body: body({ status: 'starting', version: '1.19.18' }) }, '1.19.18')[0], /the last answer was 200/);
    assert.match(healthProblems({ status: 200, body: body({ status: 'ok', version: 'dev' }) }, '1.19.18')[0], /its version is dev, not 1\.19\.18/);
    assert.match(healthProblems({ status: 200, body: body({ status: 'ok' }) }, '1.19.18')[0], /its version is missing, not 1\.19\.18/);
  });

  it('names an AIM that did not come back within 15 seconds of the installer ending, and lets one that came back in 10 seconds pass', async () => {
    const never = await runWith({ aimNeverBack: true });
    assert.equal(never.code, 1);
    assert.match(problemAt(never.text, 'restartUpdate: the update'), /AIM did not come back within 15 s of the installer's end/);
    const late = await runWith({ backAfterMs: 40_000 });
    assert.match(problemAt(late.text, 'restartUpdate: the update'), /AIM did not come back within 15 s of the installer's end/);
    const slow = await runWith({ backAfterMs: 10_000 });
    assert.equal(slow.code, 0, slow.text);
  });

  it('names an update that never became ready, an AIM that did not stop for it, and one that stopped without saying it was restarting', async () => {
    const never = await runWith({ neverReady: true });
    assert.equal(
      problemAt(never.text, 'restartUpdate: the update'),
      "install check: PROBLEM at step 'restartUpdate: the update': AIM never said '1.19.19 is ready' in its shell log within 120 s of starting with the feed; it wrote no line about the update",
    );
    const stays = await runWith({ aimStays: true });
    assert.match(problemAt(stays.text, 'restartUpdate: the update'), /AIM did not end by itself within 60 s of saying its update is ready/);
    assert.match(stays.text, /restartUpdate: ended AIM\.exe pid 600/);
    const quiet = await runWith({ noRestartingLine: true });
    assert.match(problemAt(quiet.text, 'restartUpdate: the update'), /AIM ended, but its shell log has no 'restarting to install 1\.19\.19' line: it did not stop to restart/);
  });

  it('says how far the restart update got when it never became ready, and ends the AIM it started', async () => {
    const { text } = await runWith({ neverReady: true, updateLine: 'aim: update: downloading 1.19.19: 90 %' });
    assert.ok(
      problemAt(text, 'restartUpdate: the update').endsWith("; its last line about the update: '2026-12-23T10:00:00.000Z aim: update: downloading 1.19.19: 90 %'"),
      problemAt(text, 'restartUpdate: the update'),
    );
    assert.match(text, /restartUpdate: ended AIM\.exe pid 600 \(the AIM whose update was not ready in time\)/);
    assert.match(text, /restartUpdate: ended node\.exe pid 601 \(the AIM whose update was not ready in time\)/);
    assert.ok(text.indexOf('restartUpdate: ended AIM.exe pid 600') < text.indexOf("PROBLEM at step 'restartUpdate: the update'"), 'the AIM is ended, then the wait fails');
  });

  it('lets a slow restart update pass: AIM says its update is ready 100 s after it started, and the check goes on as for a fast one', async () => {
    const { code, text } = await runWith({ readyAfterMs: 100_000 });
    assert.equal(code, 0, text);
    assert.match(text, /restartUpdate: aim: update: 1\.19\.19 is ready \(in the shell log, 10\d\.\d s after AIM started\)/);
  });

  it('lets a slow agent pass in the restart update too: an installer that ends 1000 s after it was first looked for', async () => {
    const { code, text } = await runWith({ installMs: 1_000_000 });
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /the installer was still running/);
  });

  it('lets a slow agent pass in the restart update too: an AIM that ends by itself 50 s after its update was ready', async () => {
    const { code, text } = await runWith({ stopAfterMs: 50_000 });
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /did not end by itself/);
  });

  it('names a record the restart rewrote in other bytes than it was, with both, beside what is wrong with it for the tools left out', async () => {
    const { text } = await runWith({ wrongRecord: true });
    const problem = problemAt(text, "restartUpdate: the record and the tools' folders");
    assert.match(problem, /left-out-at-install\.txt is not as it was before the update: it held "[^"]*ffmpeg[^"]*", it holds "[^"]*hugin/);
    assert.match(problem, /left-out-at-install\.txt holds .*hugin.*, it should hold .*ffmpeg/);
  });

  it('names what the restart changed of the choices: the tool that came back, the shortcut, the Run value and the approval', async () => {
    const tool = await runWith({ bringsToolBack: true });
    assert.match(problemAt(tool.text, "restartUpdate: the record and the tools' folders"), /ffmpeg's folder is still there, it was left out/);
    const link = await runWith({ dropsShortcut: true });
    assert.match(problemAt(link.text, 'restartUpdate: the desktop shortcut'), /AIM\.lnk is not there/);
    const run = await runWith({ changesRun: true });
    assert.match(problemAt(run.text, 'restartUpdate: the Run value and the approval'), /the Run value .* changed/);
    const approval = await runWith({ resetsApproval: true });
    assert.match(problemAt(approval.text, 'restartUpdate: the Run value and the approval'), /the StartupApproved value .* changed: it was 03000000/);
  });

  it('names an installer window that showed and a watch that did not run, as the silent update does', async () => {
    const shown = await runWith({ windowShown: true });
    assert.match(problemAt(shown.text, 'restartUpdate: no installer window'), /an installer window showed: AIM-[\d.]+-[a-z0-9-]+-setup\.exe/);
    const none = await runWith({ noWatch: true });
    assert.match(problemAt(none.text, 'restartUpdate: no installer window'), /the window watch did not run/);
  });

  it('names the installed version and an install that did not run', async () => {
    const wrong = await runWith({ wrongVersion: true });
    assert.match(problemAt(wrong.text, 'restartUpdate: the installed version'), /DisplayVersion is 1\.19\.17, not 1\.19\.18/);
    const noLine = await runWith({ noInstallingLine: true });
    assert.match(problemAt(noLine.text, 'restartUpdate: the install ran'), /AIM's shell log has no 'aim: update: installing 1\.19\.19 and starting it' line/);
    const nothing = await runWith({ noInstall: true, noInstallingLine: true });
    assert.match(problemAt(nothing.text, 'restartUpdate: the install ran'), /the install did not run/);
  });

  it('keeps each update\'s faults to its own steps: a window the silent update showed is not the restart\'s', async () => {
    const { world, code, text } = await runWith({}, { silent: { windowShown: true } });
    assert.equal(code, 1);
    assert.match(problemAt(text, 'silentUpdate: no installer window'), /an installer window showed/);
    assert.equal(problemAt(text, 'restartUpdate: no installer window'), '');
    assert.equal(world.watches.length, 2);
  });

  it('quits AIM at the end with AIM.exe --quit, and ends the feed and the watch, whatever happened', async () => {
    const good = await runWith({});
    assert.match(good.text, /restartUpdate: AIM quit: AIM\.exe --quit exited 0 and no AIM process is left/);
    assert.deepEqual(good.world.processes, []);
    for (const flaws of [{ neverReady: true }, { aimNeverBack: true }, { aimStays: true }]) {
      const { world } = await runWith(flaws);
      assert.deepEqual(world.feeds.map((feed) => feed.closed), [true, true], JSON.stringify(flaws));
      assert.equal(world.watchDone, undefined, 'the watch was stopped');
    }
  });

  it('ends an AIM that is left running (it did not stop) so that the uninstall is not run over it', async () => {
    const { world, text } = await runWith({ aimStays: true });
    assert.deepEqual(world.processes, []);
    assert.match(text, /install check: uninstall: the program folder/);
  });

});

describe('the restart update: what the shell log and the process list must show', () => {
  const EXECUTING = (args) => `2026-12-23T10:00:00.000Z aim: update: updater: Executing: C:\\Users\\u\\AppData\\Local\\aim-updater\\pending\\AIM-1.19.19-win-x64-setup.exe with args: ${args}`;

  it('wants the updater\'s Executing line with /S and --force-run among the arguments, whatever else is there', () => {
    assert.deepEqual(updaterRunProblems(EXECUTING('--updated,/S,--force-run')), []);
    assert.deepEqual(updaterRunProblems(EXECUTING('--updated,/S,--force-run,--package-file=C:\\x\\AIM.exe')), []);
    assert.match(updaterRunProblems(EXECUTING('--updated,--force-run')).join(), /not run silently/);
    assert.match(updaterRunProblems(EXECUTING('--updated,/S')).join(), /not told to start AIM after the install/);
    assert.equal(updaterRunProblems(EXECUTING('--updated')).length, 2);
    assert.match(updaterRunProblems('aim: update: installing 1.19.19').join(), /no 'Executing:' line/);
    assert.match(updaterRunProblems('').join(), /no 'Executing:' line/);
  });

  it('judges every Executing line: each must be silent and forced', () => {
    assert.equal(updaterRunProblems(`${EXECUTING('--updated,/S,--force-run')}\n${EXECUTING('--updated')}`).length, 2);
  });

  it('wants the line that says the installer started AIM exactly once', () => {
    const line = '2026-12-23T10:00:00.000Z aim: update: started by the installer after an update';
    assert.deepEqual(updatedLineProblems(`${line}\n`), []);
    assert.match(updatedLineProblems('').join(), /no 'started by the installer after an update' line/);
    assert.match(updatedLineProblems(`${line}\n${line}\n`).join(), /2 times/);
    assert.deepEqual(updatedLineProblems(`${line}\naim: update: other\n`), []);
  });

  describe('the main AIM', () => {
    const PROGRAM_FOLDER = String.raw`C:\Users\u\AppData\Local\Programs\AIM`;
    const aim = (pid, ppid, exe = 'AIM.exe') => ({ pid, ppid, name: exe, path: `${PROGRAM_FOLDER}\\${exe}` });

    it('is the AIM.exe of the program folder whose parent is not an AIM.exe of it: its renderers and its server are not other AIMs', () => {
      const list = [aim(10, 4), aim(11, 10), aim(12, 10), aim(13, 11), aim(14, 10, 'node.exe'), { pid: 20, ppid: 4, name: 'AIM.exe', path: String.raw`C:\Other\AIM.exe` }, { pid: 4, ppid: 1, name: 'explorer.exe', path: String.raw`C:\Windows\explorer.exe` }];
      assert.deepEqual(mainAimsIn(list, PROGRAM_FOLDER).map((p) => p.pid), [10]);
    });

    it('counts two AIMs of the same parent, compares the path as Windows does and takes a process without a known parent for a main one', () => {
      const list = [aim(10, 4), { pid: 30, ppid: 4, name: 'aim.EXE', path: `${PROGRAM_FOLDER.toLowerCase()}\\AIM.exe` }, aim(40, undefined)];
      assert.deepEqual(mainAimsIn(list, PROGRAM_FOLDER).map((p) => p.pid), [10, 30, 40]);
      assert.deepEqual(mainAimsIn([], PROGRAM_FOLDER), []);
    });

    it('is one in the verdict, or the problem names none or each of them', () => {
      assert.deepEqual(oneAimProblems([aim(10, 4)]), []);
      assert.match(oneAimProblems([]).join(), /no AIM runs from the program folder/);
      assert.match(oneAimProblems([aim(10, 4), aim(30, 4)]).join(), /2 AIMs run from the program folder: AIM\.exe pid 10, AIM\.exe pid 30/);
    });
  });
});

describe("AIM's own logs, kept when something went wrong", () => {
  const LOG_FILE = `${DATA}\\logs\\aim.log`;
  const SHELL_FILE = `${DATA}\\logs\\shell.log`;
  const PREFIX = "install check: AIM's log: ";
  const SHELL_PREFIX = "install check: AIM's shell log: ";
  /** A log of `count` lines, `line 1` to `line <count>`, as the simulated AIM writes it at its first start. */
  const logOf = (count) => Buffer.from(Array.from({ length: count }, (_, index) => `line ${index + 1}\n`).join(''));
  const logLines = (world, prefix = PREFIX) => world.log.filter((line) => line.startsWith(prefix));
  const writes = (files) => (w, kind) => {
    if (kind === 'new') for (const [file, bytes] of Object.entries(files)) w.put(file, bytes);
  };

  it('prints the last 80 lines of aim.log, each prefixed, before the clean-up removes the data folder, when a step found something wrong', async () => {
    const { world, deps } = makeWorld({ neverWrites: true, afterInstall: writes({ [LOG_FILE]: logOf(200) }) });
    assert.equal(await runInstallCheck(deps), 1);
    const lines = logLines(world);
    assert.equal(lines.length, LOG_TAIL_LINES);
    assert.equal(lines[0], `${PREFIX}line 121`);
    assert.equal(lines.at(-1), `${PREFIX}line 200`);
    const removed = world.log.findIndex((line) => line.includes('cleanup: the data folder AIM made is removed'));
    assert.ok(removed > world.log.indexOf(lines.at(-1)), 'the data folder is removed after the log was printed');
    assert.ok(!world.files.has(lower(DATA)), 'and the data folder is still removed');
  });

  it('prints the shell\'s own log too, with its own prefix and the same bounds: the failure of the start entry is logged there', async () => {
    const failure = '2026-12-05T10:00:00.000Z aim: the system did not keep the start entry: it reads stale after switching it on';
    const shell = Buffer.from(`${logOf(150).toString('latin1')}${failure}\n`, 'latin1');
    const { world, deps } = makeWorld({ neverWrites: true, silent: { noShellLog: true }, afterInstall: writes({ [LOG_FILE]: logOf(3), [SHELL_FILE]: shell }) });
    assert.equal(await runInstallCheck(deps), 1);
    const lines = logLines(world, SHELL_PREFIX);
    assert.equal(lines.length, LOG_TAIL_LINES);
    assert.equal(lines.at(-1), `${SHELL_PREFIX}${failure}`);
    assert.equal(lines[0], `${SHELL_PREFIX}line 72`);
    assert.deepEqual(logLines(world), [`${PREFIX}line 1`, `${PREFIX}line 2`, `${PREFIX}line 3`]);
    const removed = world.log.findIndex((line) => line.includes('cleanup: the data folder AIM made is removed'));
    assert.ok(removed > world.log.indexOf(lines.at(-1)));
  });

  it('prints each log once, however many problems were recorded', async () => {
    const { world, deps } = makeWorld({ neverWrites: true, settingsSignIn: false, afterInstall: writes({ [LOG_FILE]: logOf(3) }) });
    assert.equal(await runInstallCheck(deps), 1);
    assert.deepEqual(logLines(world), [`${PREFIX}line 1`, `${PREFIX}line 2`, `${PREFIX}line 3`]);
  });

  it('cuts a line that is too long, and keeps a short log whole', async () => {
    const { world, deps } = makeWorld({ neverWrites: true, afterInstall: writes({ [LOG_FILE]: Buffer.from(`short\n${'x'.repeat(5000)}\n`) }) });
    assert.equal(await runInstallCheck(deps), 1);
    const lines = logLines(world);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], `${PREFIX}short`);
    assert.equal(lines[1], `${PREFIX}${'x'.repeat(LOG_LINE_CHARS)}... (cut, 5000 characters)`);
  });

  it('reads only the end of a large log, and drops the partial first line of what it read', async () => {
    const big = Buffer.from(Array.from({ length: 30_000 }, (_, index) => `entry ${String(index).padStart(6, '0')}\n`).join(''));
    assert.ok(big.length > LOG_TAIL_BYTES);
    const { world, deps } = makeWorld({ neverWrites: true, afterInstall: writes({ [LOG_FILE]: big }) });
    const asked = [];
    const readTail = deps.fs.readTail;
    deps.fs.readTail = async (file, maxBytes) => {
      asked.push([file, maxBytes]);
      return readTail(file, maxBytes);
    };
    assert.equal(await runInstallCheck(deps), 1);
    assert.deepEqual(asked.map(([file]) => file), [LOG_FILE, SHELL_FILE]);
    assert.ok(asked.every(([, maxBytes]) => maxBytes === LOG_TAIL_BYTES));
    assert.equal(logLines(world).at(-1), `${PREFIX}entry 029999`);
    assert.equal(logLines(world).length, LOG_TAIL_LINES);
  });

  for (const [name, end] of [
    ['without a line end', ''],
    ['with a line end', '\n'],
  ]) {
    it(`a log whose end is one line longer than what is read (${name}) says so and prints the last 300 characters of that line, and does not say it is empty`, async () => {
    const huge = Buffer.from(`before\n${'a'.repeat(LOG_TAIL_BYTES)}${'b'.repeat(LOG_LINE_CHARS)}${end}`);
    const { world, deps } = makeWorld({ neverWrites: true, afterInstall: writes({ [LOG_FILE]: huge }) });
    assert.equal(await runInstallCheck(deps), 1);
    const lines = logLines(world);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], `${PREFIX}the end of the log is one line longer than the ${LOG_TAIL_BYTES} bytes read, its last ${LOG_LINE_CHARS} characters follow (${LOG_FILE})`);
    assert.equal(lines[1], `${PREFIX}${'b'.repeat(LOG_LINE_CHARS)}`);
    assert.ok(!lines.some((line) => line.includes('is empty')));
    });
  }

  it('says a log is empty when it holds nothing but line ends, and keeps that line as it was', async () => {
    const { world, deps } = makeWorld({ neverWrites: true, afterInstall: writes({ [LOG_FILE]: Buffer.from('\n\n') }) });
    assert.equal(await runInstallCheck(deps), 1);
    assert.deepEqual(logLines(world), [`${PREFIX}is empty (${LOG_FILE})`]);
  });

  it('says in one line each that a log is not there when it is not', async () => {
    const { world, deps } = makeWorld({ neverWrites: true, silent: { noShellLog: true } });
    assert.equal(await runInstallCheck(deps), 1);
    assert.deepEqual(logLines(world), [`${PREFIX}is not there (${LOG_FILE})`]);
    assert.deepEqual(logLines(world, SHELL_PREFIX), [`${SHELL_PREFIX}is not there (${SHELL_FILE})`]);
  });

  it('says in one line that a log cannot be read when the read fails, prints the other, and the clean-up goes on', async () => {
    const { world, deps } = makeWorld({ neverWrites: true, silent: { noShellLog: true }, afterInstall: writes({ [LOG_FILE]: logOf(2), [SHELL_FILE]: logOf(1) }) });
    const readTail = deps.fs.readTail;
    deps.fs.readTail = async (file, maxBytes) => {
      if (lower(file) === lower(LOG_FILE)) throw new Error('EBUSY');
      return readTail(file, maxBytes);
    };
    assert.equal(await runInstallCheck(deps), 1);
    assert.deepEqual(logLines(world), [`${PREFIX}could not be read (EBUSY)`]);
    assert.deepEqual(logLines(world, SHELL_PREFIX), [`${SHELL_PREFIX}line 1`]);
    assert.ok(!world.files.has(lower(DATA)));
  });

  it('prints them when a step stopped the check, too (a failure that is not a recorded problem)', async () => {
    const { world, deps } = makeWorld({ driveFails: () => true, driveText: () => [['error', 'boom']] });
    world.put(LOG_FILE, logOf(2));
    assert.equal(await runInstallCheck(deps), 1);
    assert.deepEqual(logLines(world), [`${PREFIX}line 1`, `${PREFIX}line 2`]);
  });

  it('prints nothing when the check passes, whatever the logs hold', async () => {
    const { world, deps } = makeWorld({ afterInstall: writes({ [LOG_FILE]: logOf(10), [SHELL_FILE]: logOf(10) }) });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.ok(!joined(world).includes("AIM's log"));
    assert.ok(!joined(world).includes("AIM's shell log"));
  });

  it('prints nothing in `--clean`: no problem was recorded there', async () => {
    const { world, deps } = leftBehindWorld();
    world.put(LOG_FILE, logOf(4));
    assert.equal(await runClean(deps), 0);
    assert.deepEqual(logLines(world), []);
  });

  it('names the two files as the app does: aim.log is paths.ts\'s LOG_NAME in the logs folder, shell.log is shell-log.ts\'s SHELL_LOG_NAME', () => {
    const source = (name) => readFileSync(path.join(import.meta.dirname, '..', 'apps', 'desktop', 'src', name), 'utf8');
    const shellName = /export const SHELL_LOG_NAME = '([^']+)'/.exec(source('shell-log.ts'))?.[1];
    const serverName = /const LOG_NAME = '([^']+)'/.exec(source('paths.ts'))?.[1];
    const folder = /const LOG_FOLDER = '([^']+)'/.exec(source('paths.ts'))?.[1];
    assert.deepEqual(
      APP_LOGS.map(({ parts }) => parts),
      [
        [folder, serverName],
        [folder, shellName],
      ],
    );
    assert.deepEqual(APP_SHELL_LOG.parts, [folder, shellName], 'the shell log is named by its own constant, which the update phase reads the updater\'s lines from');
    assert.equal(APP_LOGS[1], APP_SHELL_LOG);
    assert.match(source('main.ts'), /createShellLog\(path\.join\(path\.dirname\(plan\.paths\.logFile\), SHELL_LOG_NAME\)/, 'the shell log sits beside the server\'s log');
  });

  it('keeps the bound arithmetic exact: the clean-up phase is the window close, the removal of an install, one dump and two reads allowances, and the logs\' local reads (two, one bounded read each) are inside the second', () => {
    assert.equal(PHASE_SECONDS.cleanup, BOUNDS.close + BOUNDS.quit + BOUNDS.cleanupUninstall + BOUNDS.dump + 2 * BOUNDS.reads);
    assert.equal(CLEAN_WORST_SECONDS, BOUNDS.close + BOUNDS.quit + BOUNDS.cleanupUninstall + 2 * BOUNDS.reads, '`--clean` prints no log');
  });
});

describe('the words for how far an update got', () => {
  it('say the last line of the log that holds an update line, trimmed, or that there is none', () => {
    assert.equal(lastUpdateWords(''), 'it wrote no line about the update');
    assert.equal(lastUpdateWords('2026-12-23T10:00:00.000Z aim: tray: made\n'), 'it wrote no line about the update');
    assert.equal(
      lastUpdateWords('2026-12-23T10:00:01.000Z aim: update: downloading 1.19.19: 80 %\n2026-12-23T10:00:02.000Z aim: update: downloading 1.19.19: 90 %\n2026-12-23T10:00:03.000Z aim: tray: made\n'),
      "its last line about the update: '2026-12-23T10:00:02.000Z aim: update: downloading 1.19.19: 90 %'",
    );
    assert.equal(lastUpdateWords('  aim: update: one  \r\naim: update: two  \r\n'), "its last line about the update: 'aim: update: two'", 'a CRLF line end and spaces around the line are not part of it');
  });

  it('cut a line longer than the log dump allows as the dump cuts it', () => {
    const line = `2026-12-23T10:00:01.000Z aim: update: ${'x'.repeat(5000)}`;
    assert.equal(lastUpdateWords(`${line}\n`), `its last line about the update: '${logTailOf(line, { lines: 1 })[0]}'`);
    assert.equal(lastUpdateWords(`${line}\n`), `its last line about the update: '${line.slice(0, LOG_LINE_CHARS)}... (cut, ${line.length} characters)'`);
  });
});

describe('the end of a log', () => {
  it('is the last lines, a partial first line dropped when the text was cut, the empty end dropped, a CRLF end as a line end', () => {
    assert.deepEqual(logTailOf('a\nb\nc\n', { lines: 2 }), ['b', 'c']);
    assert.deepEqual(logTailOf('half\nb\nc\n', { cut: true }), ['b', 'c']);
    assert.deepEqual(logTailOf('a\r\nb\r\n'), ['a', 'b']);
    assert.deepEqual(logTailOf(''), []);
    assert.deepEqual(logTailOf('abcdef', { chars: 3 }), ['abc... (cut, 6 characters)']);
  });
});

// ── the real wiring: reg.exe, the file system, the page's words and the command ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('the registry through reg.exe', () => {
  /** A fake `run` that answers each call from `answers` (by its arguments joined) and keeps the calls. */
  const fakeRun = (answers) => {
    const calls = [];
    const run = async (file, args) => {
      calls.push([path.win32.basename(file), ...args]);
      return answers[args.join(' ')] ?? { code: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.' };
    };
    return { run, calls };
  };

  it('queries a key (with /s for the subkeys too), parses the answer, and reads a missing key as no blocks', async () => {
    const { run, calls } = fakeRun({ [`query ${RUN_KEY}`]: { code: 0, stdout: SAMPLE, stderr: '' } });
    const registry = createRegistry(run);
    assert.equal(valueIn(await registry.query(RUN_KEY), RUN_KEY, 'One Drive').type, 'REG_SZ');
    assert.deepEqual(await registry.query(String.raw`HKCU\Software\Nothing`, true), []);
    assert.deepEqual(calls, [['reg.exe', 'query', RUN_KEY], ['reg.exe', 'query', String.raw`HKCU\Software\Nothing`, '/s']]);
  });

  it('deletes a value or a key without asking, and treats "not found" as done but any other failure as a failure', async () => {
    const { run, calls } = fakeRun({ [`delete ${RUN_KEY} /v ${ENTRY_NAME} /f`]: { code: 0, stdout: '', stderr: '' }, 'delete HKCU\\Software\\Bad /f': { code: 1, stdout: '', stderr: 'ERROR: Access is denied.' } });
    const registry = createRegistry(run);
    await registry.deleteValue(RUN_KEY, ENTRY_NAME);
    await registry.deleteKey(String.raw`HKCU\Software\Missing`);
    await assert.rejects(registry.deleteKey(String.raw`HKCU\Software\Bad`), /Access is denied/);
    assert.deepEqual(calls[0], ['reg.exe', 'delete', RUN_KEY, '/v', ENTRY_NAME, '/f']);
  });

  it('writes a binary value without asking (the hexadecimal text, as reg add takes it), and a failure is a failure', async () => {
    const hex = taskManagerOff(0);
    const { run, calls } = fakeRun({ [`add ${APPROVED_KEY} /v ${ENTRY_NAME} /t REG_BINARY /d ${hex} /f`]: { code: 0, stdout: 'The operation completed successfully.', stderr: '' }, [`add ${APPROVED_KEY} /v Other /t REG_BINARY /d ${hex} /f`]: { code: 1, stdout: '', stderr: 'ERROR: Access is denied.\r\n' } });
    const registry = createRegistry(run);
    await registry.setBinary(APPROVED_KEY, ENTRY_NAME, hex);
    assert.deepEqual(calls[0], ['reg.exe', 'add', APPROVED_KEY, '/v', ENTRY_NAME, '/t', 'REG_BINARY', '/d', hex, '/f']);
    await assert.rejects(registry.setBinary(APPROVED_KEY, 'Other', hex), /Access is denied/);
  });
});

describe('the file system', () => {
  it('lists, reads, measures and removes under a folder, and answers null or undefined for what is not there', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'install-check-fs-'));
    try {
      const fs = createFs();
      await mkdir(path.join(root, 'a', 'b'), { recursive: true });
      await writeFile(path.join(root, 'a', 'one.txt'), '12345');
      await writeFile(path.join(root, 'a', 'b', 'two.txt'), '123');
      assert.equal(await fs.exists(path.join(root, 'a')), true);
      assert.equal(await fs.exists(path.join(root, 'nothing')), false);
      assert.deepEqual((await fs.list(path.join(root, 'a'))).toSorted(), ['b', 'one.txt']);
      assert.equal(await fs.list(path.join(root, 'nothing')), null);
      assert.equal((await fs.read(path.join(root, 'a', 'one.txt'))).toString(), '12345');
      assert.equal(await fs.read(path.join(root, 'nothing.txt')), undefined);
      assert.equal(await fs.sizeOf(path.join(root, 'a')), 8);
      assert.deepEqual(await fs.readTail(path.join(root, 'a', 'one.txt'), 3), { bytes: Buffer.from('345'), cut: true });
      assert.deepEqual(await fs.readTail(path.join(root, 'a', 'one.txt'), 10), { bytes: Buffer.from('12345'), cut: false });
      assert.equal(await fs.readTail(path.join(root, 'nothing.txt'), 10), undefined);
      await fs.write(path.join(root, 'written.txt'), 'stop\n');
      assert.equal((await fs.read(path.join(root, 'written.txt'))).toString(), 'stop\n');
      const modified = await fs.modified(path.join(root, 'written.txt'));
      assert.ok(Number.isFinite(modified) && Math.abs(modified - Date.now()) < 60_000, 'the time of the last write, in milliseconds');
      assert.equal(await fs.modified(path.join(root, 'nothing.txt')), undefined);
      await fs.remove(path.join(root, 'a'));
      assert.equal(await fs.exists(path.join(root, 'a')), false);
      await fs.remove(path.join(root, 'a'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('the words of the components page, from the build\'s own facts', () => {
  it('are the four required lines and the optional ones in the manifest\'s order, the version and ExifTool from the build', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'install-check-page-'));
    try {
      const serverDir = path.join(root, 'server');
      await mkdir(path.join(serverDir, 'worker', 'node_modules', 'exiftool-vendored.exe'), { recursive: true });
      await writeFile(path.join(serverDir, 'worker', 'node_modules', 'exiftool-vendored.exe', 'package.json'), JSON.stringify({ name: 'exiftool-vendored.exe', version: '13.59.3' }));
      const page = pageWordsOf({ version: '1.19.18', serverDir });
      assert.equal(page.required.length, 4);
      assert.deepEqual(page.required, ['AIM', 'Node.js', 'ExifTool', 'Visual C++ Runtime']);
      assert.deepEqual(page.optional.map((tool) => tool.id), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin']);
      assert.deepEqual(page.optional.map((tool) => tool.label), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'Hugin']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

const LANE_ENV = { AIM_INSTALL_CHECK: 'lane', JENKINS_URL: 'https://jenkins.example/', NODE_NAME: 'windows-agent' };

describe('the command', () => {
  const quiet = () => {
    const lines = [];
    return { lines, log: (line) => lines.push(line) };
  };
  const io = (extra = {}) => ({ platform: 'win32', root: String.raw`C:\ws\aim`, exists: async () => true, expected: EXPECTED, makeDeps: () => ({ made: true }), run: async () => 0, ...extra });

  it('does not start on a machine that is not Windows, without VERSION or with a bad one, without the installer or without AutoHotkey (exit 2, and says why)', async () => {
    for (const [env, extra, why] of [
      [{ VERSION: '1.19.18', ...LANE_ENV }, { platform: 'linux' }, /runs only on the Windows build agent/],
      [{ ...LANE_ENV }, {}, /needs VERSION/],
      [{ VERSION: 'one', ...LANE_ENV }, {}, /not MAJOR\.MINOR\.PATCH/],
      [{ VERSION: '1.20.4-rc.1', ...LANE_ENV }, {}, /VERSION '1\.20\.4-rc\.1' is not MAJOR\.MINOR\.PATCH/],
      [{ VERSION: '1.20', ...LANE_ENV }, {}, /VERSION '1\.20' is not MAJOR\.MINOR\.PATCH/],
      [{ VERSION: '1.19.18', ...LANE_ENV }, { exists: async (file) => !file.endsWith('setup.exe') }, /is not there \(corepack pnpm build:desktop makes it\)/],
      [{ VERSION: '1.19.18', ...LANE_ENV }, { exists: async (file) => !file.endsWith('AutoHotkey64.exe') }, /AutoHotkey64\.exe is not there/],
    ]) {
      const { lines, log } = quiet();
      assert.equal(await runCommand(env, io({ ...extra, log })), 2);
      assert.match(lines.join('\n'), why);
    }
  });

  it('runs the check with the installer\'s path and the page\'s words and answers its exit code', async () => {
    let given;
    for (const code of [0, 1]) {
      const { log } = quiet();
      const exit = await runCommand({ VERSION: '1.19.18', LOCALAPPDATA: LOCAL, ...LANE_ENV }, io({ log, makeDeps: (parts) => ((given = parts), { made: true }), run: async (deps) => (deps.made ? code : 9) }));
      assert.equal(exit, code);
    }
    assert.equal(given.installer, String.raw`C:\ws\aim\dist\desktop\AIM-1.19.18-win-x64-setup.exe`);
    assert.equal(given.zipFile, String.raw`C:\ws\aim\dist\desktop\AIM-1.19.18-win-x64.zip`, 'the zip beside the installer: the check looks for the tools in it');
    assert.equal(given.expected, EXPECTED);
    assert.equal(given.env.LOCALAPPDATA, LOCAL);
  });
});

// ── the guard: the check runs only on the lane, and --clean (the clean-up alone, for a stage that was killed) ──────────────────────────────────────────────────────────────────────

describe('the guard that keeps the check on the build agent', () => {
  const quiet = () => {
    const lines = [];
    return { lines, log: (line) => lines.push(line) };
  };

  it('names what the lane has: the opt-in the stage sets and the two variables Jenkins sets', () => {
    assert.deepEqual(laneProblems(LANE_ENV), []);
    assert.match(laneProblems({ ...LANE_ENV, AIM_INSTALL_CHECK: undefined }).join('\n'), /AIM_INSTALL_CHECK=lane/);
    assert.match(laneProblems({ ...LANE_ENV, AIM_INSTALL_CHECK: 'yes' }).join('\n'), /AIM_INSTALL_CHECK=lane/);
    assert.match(laneProblems({ ...LANE_ENV, JENKINS_URL: '' }).join('\n'), /JENKINS_URL/);
    assert.match(laneProblems({ ...LANE_ENV, NODE_NAME: undefined }).join('\n'), /NODE_NAME/);
    assert.equal(laneProblems({}).length, 3);
  });

  it('refuses with exit 2, one line and nothing touched when any of the three is missing, for the check and for --clean', async () => {
    for (const clean of [false, true]) {
      for (const missing of ['AIM_INSTALL_CHECK', 'JENKINS_URL', 'NODE_NAME']) {
        const env = { VERSION: '1.19.18', ...LANE_ENV, [missing]: undefined };
        const { lines, log } = quiet();
        let touched = false;
        const exit = await runCommand(env, { platform: 'win32', root: String.raw`C:\ws\aim`, exists: async () => ((touched = true), true), expected: EXPECTED, makeDeps: () => ((touched = true), {}), run: async () => ((touched = true), 0), runClean: async () => ((touched = true), 0), clean, log });
        assert.equal(exit, 2, `${missing} ${clean}`);
        assert.equal(lines.length, 1);
        assert.match(lines[0], new RegExp(`refused.*${missing}.*nothing was touched`));
        assert.equal(touched, false, 'not a file looked at, no dependency made');
      }
    }
  });
});

/** A PC a killed check left behind: the install, the start entry, AIM running, a data folder the check made, and the state file. */
function leftBehindWorld(options = {}, dataBefore = null) {
    const made = makeWorld(options);
    const { world } = made;
    world.put(PROGRAM);
    world.put(`${PROGRAM}\\AIM.exe`, Buffer.alloc(100));
    world.put(UNINSTALLER, Buffer.alloc(10));
    world.put(`${TOOLS}\\ffmpeg\\ffmpeg.exe`, Buffer.alloc(100));
    world.uninstall = [{ keyName: GUID, values: [{ name: 'DisplayName', type: 'REG_SZ', data: 'AIM 1.19.18' }, { name: 'UninstallString', type: 'REG_SZ', data: `"${UNINSTALLER}" /currentuser` }] }];
    world.run = `"${PROGRAM}\\AIM.exe" --hidden`;
    world.approved = '020000000000000000000000';
    world.processes.push({ pid: 500, name: 'AIM.exe', path: `${PROGRAM}\\AIM.exe` });
    world.put(`${DATA}\\desktop.json`, Buffer.from('{}'));
    if (dataBefore !== null) for (const name of dataBefore) world.put(`${DATA}\\${name}`, Buffer.from('mine'));
    world.stateData = { installer: INSTALLER, dataBefore };
    return made;
}

describe('the clean-up alone (--clean)', () => {
  const leftBehind = leftBehindWorld;

  it('does nothing and says so when no check was left running (no state)', async () => {
    const { world, deps } = makeWorld();
    assert.equal(await runClean(deps), 0);
    assert.match(joined(world), /install check: clean: no install check was left running here/);
    assert.deepEqual(world.calls, [], 'no program was run, no window closed');
    assert.deepEqual(world.deleted, []);
  });

  it('cleans up what a killed check left (the install, the start entry, AIM, the data folder it made), and removes its state', async () => {
    const { world, deps } = leftBehind();
    assert.equal(await runClean(deps), 0, joined(world));
    assert.ok(!world.files.has(lower(PROGRAM)) && !world.files.has(lower(DATA)));
    assert.deepEqual([world.uninstall, world.run, world.approved, world.processes, world.stateData], [[], undefined, undefined, [], undefined]);
    assert.match(joined(world), /clean: a check was left unfinished/);
  });

  it('ends the installer the updater started and removes its cache folder, which the exact path of the check\'s own installer does not reach', async () => {
    const { world, deps } = leftBehind();
    world.processes.push(UPDATER_INSTALLER);
    world.put(UPDATER_INSTALLER.path, Buffer.alloc(10));
    assert.equal(await runClean(deps), 0, joined(world));
    assert.deepEqual(world.processes, []);
    assert.ok(!world.files.has(lower(UPDATER_CACHE)), joined(world));
    assert.match(joined(world), /cleanup: ended AIM-[\d.]+-[a-z0-9-]+-setup\.exe pid 9100 \(the installer the updater started\)/);
  });

  it('removes the updater\'s cache folder by its name when no installer runs from it any more (the update downloaded it, the check was killed), and nothing else under the app data', async () => {
    const { world, deps } = leftBehind();
    world.put(UPDATER_INSTALLER.path, Buffer.alloc(10));
    for (const other of NOT_THE_CACHE) world.put(other, Buffer.alloc(5));
    assert.equal(await runClean(deps), 0, joined(world));
    assert.ok(!world.files.has(lower(UPDATER_CACHE)), joined(world));
    for (const kept of NOT_THE_CACHE) assert.ok(world.files.has(lower(kept)), `${kept} is none of the cache folder's`);
    assert.match(joined(world), /cleanup: removed the updater's cache folder/);
  });

  it('says nothing of the updater\'s cache folder when there is none', async () => {
    const { world, deps } = leftBehind();
    assert.equal(await runClean(deps), 0, joined(world));
    assert.doesNotMatch(joined(world), /updater's cache folder/);
  });

  it('removes only what the check made of a data folder that was there before it', async () => {
    const { world, deps } = leftBehind({}, ['mine.txt']);
    assert.equal(await runClean(deps), 0, joined(world));
    assert.deepEqual(world.childrenOf(DATA), ['mine.txt']);
  });

  it('answers 1 and keeps its state when it cannot leave the PC clean', async () => {
    const { world, deps } = leftBehind();
    const remove = deps.fs.remove;
    deps.fs.remove = async (p) => {
      if (lower(p) === lower(DATA)) throw new Error('EBUSY');
      return remove(p);
    };
    assert.equal(await runClean(deps), 1);
    assert.ok(world.stateData !== undefined);
  });

  it('is what the command runs for --clean, with the lane\'s env, without needing VERSION or the installer', async () => {
    const lines = [];
    let ran;
    const exit = await runCommand({ ...LANE_ENV }, { platform: 'win32', root: String.raw`C:\ws\aim`, exists: async () => true, makeDeps: () => ({ made: true }), runClean: async (deps) => ((ran = deps), 0), log: (line) => lines.push(line), clean: true });
    assert.equal(exit, 0);
    assert.deepEqual(ran, { made: true });
  });
});

// ── the bounds, the observed refusal, the clean-up's reach, the first start, the dump ──────────────────────────────────────────────────────────────────────────────────

describe('the bounds', () => {
  it('give each phase its worst case from the one table the code waits by, and the stage the sum plus a minute, rounded up to a whole minute', () => {
    const phases = PHASE_SECONDS;
    assert.deepEqual(Object.keys(phases), ['before', 'refusal', 'newInstall', 'upgrade', 'silentUpdate', 'restartUpdate', 'uninstall', 'cleanup']);
    assert.equal(WORST_CASE_SECONDS, Object.values(phases).reduce((sum, seconds) => sum + seconds, 0));
    assert.equal(INSTALL_CHECK_MINUTES, Math.ceil((WORST_CASE_SECONDS + 60) / 60), 'the stage outlasts the worst case by at least a minute and by less than two');
    assert.equal(CLEAN_MINUTES, Math.ceil((CLEAN_WORST_SECONDS + 60) / 60));
  });

  it('count each wait once: the uninstall step\'s run and its poll share one bound, as the clean-up\'s do, and the drive\'s overhead is the script\'s waits', () => {
    assert.equal(PHASE_SECONDS.uninstall, BOUNDS.installerEnd + BOUNDS.uninstall + BOUNDS.installerEnd + BOUNDS.reads, 'one bound for the uninstaller and the wait for its work, not two, one for another installer to end before it and one for its own copy to end after');
    assert.equal(driveSeconds(900), BOUNDS.pageWait + 900 + BOUNDS.controlWait + BOUNDS.closeWait + BOUNDS.driveSlack, 'the components page, the tree\'s lines, the install and the Finish page, the close, slack');
    assert.ok(PHASE_SECONDS.newInstall >= driveSeconds(BOUNDS.newInstall) + BOUNDS.tail + BOUNDS.appear + BOUNDS.firstStart + BOUNDS.quit + BOUNDS.quitSettle);
    assert.ok(PHASE_SECONDS.before >= BOUNDS.quit + BOUNDS.cleanupUninstall, 'the removal of what an earlier check left is counted');
    assert.ok(PHASE_SECONDS.cleanup >= BOUNDS.close + BOUNDS.quit + BOUNDS.cleanupUninstall + BOUNDS.dump);
    assert.ok(WORST_CASE_SECONDS / 60 > 195 && WORST_CASE_SECONDS / 60 < 215, `about 205 minutes: the first six phases, the silent update's 63 and the restart update's 40: ${WORST_CASE_SECONDS / 60}`);
  });

  it('count the silent update\'s waits once each: another installer to end, the set-up drive and its installer\'s end, the three reads of its set-up, the update\'s five waits, the end of the watch, the judging reads and one dump', () => {
    const update = BOUNDS.updateReady + BOUNDS.updateStop + BOUNDS.updateAppear + BOUNDS.updateInstall + BOUNDS.updateSettle;
    assert.equal(
      PHASE_SECONDS.silentUpdate,
      BOUNDS.installerEnd + driveSeconds(BOUNDS.upgradeInstall) + BOUNDS.installerEnd + BOUNDS.tail + 3 * BOUNDS.reads + update + WATCH_END_SECONDS + BOUNDS.reads + BOUNDS.dump,
    );
    assert.equal(WATCH_END_SECONDS, BOUNDS.watchMargin + BOUNDS.close, 'the run of the watch is bounded by its own limit and a minute: that is the most the end of the update can wait for it after the waits');
    assert.equal(BOUNDS.watchStop, undefined, 'the end of the watch is bounded by the watch\'s own run, not by a bound of its own');
    assert.equal(WATCH_SECONDS, update + BOUNDS.watchMargin, 'the silent update\'s watch has its own waits and a margin: the stop file is written at the end of the waits, so a run that keeps its bounds never reaches it');
    assert.equal(WATCH_SECONDS + BOUNDS.close, update + WATCH_END_SECONDS, 'a watch that ignores the stop file runs to its limit and a minute from its start: the silent phase counts exactly that, the waits and the end');
    assert.equal(BOUNDS.watchMargin, 120, 'the margin covers the feed\'s and AIM\'s start before the first wait, each poll that overshoots its wait and a slow process list (two reads\' allowances), and costs the phase nothing: it is in no phase bound');
    assert.ok(BOUNDS.watchMargin >= 2 * BOUNDS.reads);
    assert.equal(BOUNDS.updateInstall, BOUNDS.upgradeInstall, 'a silent install extracts what the driven upgrade extracts');
  });

  it('have the waits the platform builds measured: twice the largest whole time, up to the next ten seconds, and the bound an appearance already has where the builds saw it at the same look', () => {
    const twice = (measured) => Math.ceil((measured * 2) / 10) * 10;
    assert.equal(BOUNDS.updateReady, twice(59.1), 'the wait is AIM\'s start, the check of the feed and the download of the installer: it took 26.8 s to 59.1 s');
    assert.equal(BOUNDS.updateStop, twice(29.3), 'AIM ended by itself 7.2 s to 29.3 s after its update was ready');
    assert.equal(BOUNDS.updateInstall, twice(600.8), 'the installer an update starts took 518.5 s to 600.8 s');
    assert.equal(BOUNDS.upgradeInstall, BOUNDS.updateInstall, 'the same work as the silent install, which has the same bound; the driven upgrades took 475.0 s to 583.5 s whole');
    assert.equal(BOUNDS.newInstall, twice(500.3), 'a whole new-install drive took 436.5 s to 500.3 s');
    assert.equal(BOUNDS.updateAppear, BOUNDS.appear, 'the installer was seen at the same look that saw AIM end');
    assert.equal(BOUNDS.restartAppear, BOUNDS.appear, 'AIM was back 1.5 s after the installer ended');
    assert.deepEqual([BOUNDS.updateReady, BOUNDS.updateStop, BOUNDS.updateInstall, BOUNDS.upgradeInstall, BOUNDS.newInstall, BOUNDS.updateAppear, BOUNDS.restartAppear], [120, 60, 1210, 1210, 1010, 15, 15]);
    assert.deepEqual([driveSeconds(BOUNDS.newInstall), driveSeconds(BOUNDS.upgradeInstall)], [1290, 1490], 'the limit of a drive: the pages, the install, the close and the slack');
    assert.deepEqual([WATCH_SECONDS, RESTART_WATCH_SECONDS], [1545, 1560]);
  });

  it('gives the driven installs the new waits: the script is told how long to wait for the install, and its run is limited a little longer', async () => {
    const { world, deps } = makeWorld({});
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    const waitsOf = (start) => [start.args.find((arg) => arg.startsWith('installWait=')), start.limitMs];
    const [first, upgrade, setUp] = world.driveStarts;
    assert.deepEqual([first.kind, upgrade.kind, setUp.kind], ['new', 'upgrade', 'silentUpdate']);
    assert.deepEqual(waitsOf(first), ['installWait=1010', 1290_000], 'the new install');
    assert.deepEqual(waitsOf(upgrade), ['installWait=1210', 1490_000], 'the upgrade');
    assert.deepEqual(waitsOf(setUp), ['installWait=1210', 1490_000], 'the silent update\'s set-up');
  });

  it('count the restart update\'s waits once each: another installer to end, the read of the choices, the update\'s waits and the wait for AIM to come back, the end of the watch, the judging reads, one dump and the quit', () => {
    const update = BOUNDS.updateReady + BOUNDS.updateStop + BOUNDS.updateAppear + BOUNDS.updateInstall + BOUNDS.restartAppear + BOUNDS.updateSettle;
    assert.equal(BOUNDS.restartAppear, 15, 'AIM is started by the installer as it ends: 15 seconds after the end is a start that went wrong');
    assert.equal(RESTART_WATCH_SECONDS, update + BOUNDS.watchMargin, 'the restart update\'s watch has the restart\'s waits (AIM\'s return too) and the margin');
    assert.equal(RESTART_WATCH_SECONDS + BOUNDS.close, update + WATCH_END_SECONDS, 'and the phase counts exactly what a watch that ignores the stop file can take');
    assert.ok(RESTART_WATCH_SECONDS > WATCH_SECONDS);
    assert.equal(
      PHASE_SECONDS.restartUpdate,
      BOUNDS.installerEnd + BOUNDS.reads + update + WATCH_END_SECONDS + 3 * BOUNDS.reads + BOUNDS.dump + BOUNDS.firstStart + BOUNDS.pageGet + BOUNDS.quit + BOUNDS.quitSettle,
    );
    assert.equal(BOUNDS.pageGet, 10, 'one look at the page is cut at 10 s, and the last look may end that long after the first start\'s bound');
  });

  it('are the bounds a run really keeps: an uninstaller that does nothing is waited for once, in the step and in the clean-up', async () => {
    const { world, deps } = makeWorld({ uninstallDoesNothing: true });
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.clock < 900_000, `the step's 360 s and the clean-up's 300 s, not twice each: ${world.clock / 1000} s`);
    const cleaned = leftBehindWorld({ uninstallDoesNothing: true });
    const before = cleaned.world.clock;
    assert.equal(await runClean(cleaned.deps), 0);
    assert.ok(cleaned.world.clock - before >= 300_000 && cleaned.world.clock - before <= CLEAN_MINUTES * 60_000, `the clean-up alone keeps its one bound: ${(cleaned.world.clock - before) / 1000} s`);
  });

  it('are sampled every 15 seconds on the lane, so the process list costs little while the files are extracted', () => {
    assert.equal(BOUNDS.watchEvery, 15);
    assert.equal(realDeps({ env: {}, installer: INSTALLER, workDir: WORK, expected: EXPECTED }).sampleMs, 15_000);
  });

  it('gives the silent update its real parts: the build\'s version from the environment, the loopback feed, a program started without waiting, and the files and registry writes it needs', () => {
    const real = realDeps({ env: { VERSION: '1.19.18' }, installer: INSTALLER, workDir: WORK, expected: EXPECTED });
    assert.equal(real.version, '1.19.18');
    for (const member of ['feed', 'start']) assert.equal(typeof real[member], 'function', member);
    assert.equal(typeof real.fs.write, 'function');
    assert.equal(typeof real.fs.modified, 'function');
    assert.equal(typeof real.registry.setBinary, 'function');
    assert.equal(realDeps({ env: {}, installer: INSTALLER, workDir: WORK, expected: EXPECTED }).version, undefined);
  });
});

describe('a drive script that AutoHotkey could not load', () => {
  const LOAD_ERROR = `${AHK_SCRIPT} (105) : ==> The following reserved word must not be used as a variable name:\r\n"until"\r\n`;

  it("puts AutoHotkey's own message in the failure line instead of 'wrote no error'", async () => {
    const { world, deps } = makeWorld({ scriptLoadError: LOAD_ERROR });
    assert.equal(await runInstallCheck(deps), 1);
    const line = lastLine(world);
    assert.match(line, /FAILED at step 'new install: the drive': the drive script exited 2 and wrote no error; AutoHotkey said: /);
    assert.ok(line.includes('(105) : ==> The following reserved word must not be used as a variable name: "until"'), line);
    assert.ok(!line.includes('wrote no error (a script error'), 'the old claim that AutoHotkey shows the error on the desktop is gone');
    assert.ok(!line.includes('\n') && !line.includes('\r'), 'one line');
    const text = joined(world);
    assert.ok(text.includes("cleanup: left: the installer's windows could not be closed (the script exited 2; AutoHotkey said: "), text);
    assert.match(text, /the windows could not be dumped \(the script exited 2; AutoHotkey said: .*reserved word/);
  });

  it('keeps what AutoHotkey had said in the line of a drive that ran out of its bound, and adds nothing when it had said nothing', async () => {
    const said = makeWorld({ timedOutOutput: 'Error: a run-time error in the script\r\n    Line 77\r\n' });
    assert.equal(await runInstallCheck(said.deps), 1);
    assert.match(lastLine(said.world), /FAILED at step 'new install: the drive': the drive script did not finish within \d+(\.\d+)? minutes; AutoHotkey said: Error: a run-time error in the script Line 77$/);
    const silent = makeWorld({ timedOutOutput: '' });
    assert.equal(await runInstallCheck(silent.deps), 1);
    assert.match(lastLine(silent.world), /the drive script did not finish within \d+(\.\d+)? minutes$/);
  });

  it('says so when AutoHotkey printed nothing', async () => {
    const { world, deps } = makeWorld({ scriptLoadError: '' });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /the drive script exited 2 and wrote no error; AutoHotkey printed nothing/);
  });

  it("keeps AutoHotkey's words on one line and cuts them to a sane length", () => {
    assert.equal(ahkWords({ output: '  a\r\n\tb  \n' }), 'AutoHotkey said: a b');
    assert.equal(ahkWords({ output: '' }), 'AutoHotkey printed nothing');
    assert.equal(ahkWords({}), 'AutoHotkey printed nothing');
    const long = ahkWords({ output: 'x'.repeat(5000) });
    assert.ok(long.length <= 'AutoHotkey said: '.length + AHK_OUTPUT_LIMIT + 3, `${long.length}`);
    assert.ok(long.endsWith('...'));
  });
});

describe('the real AutoHotkey run', () => {
  /** realDeps over a fake program runner that records what it was asked and answers like execFile (a result, or an error with code, stdout and stderr). */
  const withExecute = (answer) => {
    const asked = [];
    const execute = async (file, args, options) => {
      asked.push({ file, args, options });
      return answer();
    };
    return { asked, deps: realDeps({ env: {}, installer: INSTALLER, workDir: WORK, expected: EXPECTED, execute }) };
  };

  it("starts AutoHotkey with /ErrorStdOut=UTF-8 first, so a load-time error is written out and no dialog for it comes up on the build desktop (a run-time error is kept off it by the script's own OnError and try), and the script's own arguments after it", async () => {
    const { asked, deps } = withExecute(() => ({ stdout: '', stderr: '' }));
    const run = await deps.runAhk(['mode=drive', 'result=r.txt'], { timeoutMs: 5000 });
    assert.deepEqual(run, { exitCode: 0, timedOut: false, output: '' });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].file, AUTOHOTKEY);
    assert.deepEqual(asked[0].args, ['/ErrorStdOut=UTF-8', AHK_SCRIPT, 'mode=drive', 'result=r.txt']);
    assert.equal(asked[0].options.timeout, 5000);
  });

  it("captures AutoHotkey's message from stdout and stderr when it exits non-zero", async () => {
    const { deps } = withExecute(() => {
      throw Object.assign(new Error('Command failed'), { code: 2, stdout: 'x.ahk (105) : ==> reserved word\r\n', stderr: 'and more\r\n' });
    });
    const run = await deps.runAhk([], { timeoutMs: 5000 });
    assert.equal(run.exitCode, 2);
    assert.equal(run.timedOut, false);
    assert.match(run.output, /x\.ahk \(105\) : ==> reserved word/);
    assert.match(run.output, /and more/);
  });

  it('reports a run that outlived its bound as timed out, with what it had said', async () => {
    const { deps } = withExecute(() => {
      throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', code: null, stdout: 'partial', stderr: '' });
    });
    const run = await deps.runAhk([], { timeoutMs: 5000 });
    assert.deepEqual(run, { exitCode: null, timedOut: true, output: 'partial' });
  });

  it("gives every other program's run its output too", async () => {
    const { deps } = withExecute(() => ({ stdout: 'out', stderr: 'err' }));
    assert.deepEqual(await deps.run(INSTALLER, [], { timeoutMs: 1 }), { exitCode: 0, timedOut: false, output: 'outerr' });
  });
});

describe('the refusal of /allusers, as observed', () => {
  it('says that the installer was seen and not elevated when the sampler saw it, and that consent.exe and elevation were not observed when the run was too short', async () => {
    const seen = makeWorld();
    assert.equal(await runInstallCheck(seen.deps), 0, joined(seen.world));
    assert.match(joined(seen.world), /refusal: \/allusers \/S exited 2, nothing was installed, the installer was seen: no consent\.exe came up and it was not elevated/);
    const fast = makeWorld({ fastRefusal: true });
    assert.equal(await runInstallCheck(fast.deps), 0, joined(fast.world));
    assert.match(joined(fast.world), /refusal: \/allusers \/S exited 2 and nothing was installed \(it ended before the process list was read: consent\.exe and elevation were not observed\)/);
  });
});

describe('the uninstall entries that are AIM\'s own', () => {
  it('say whether they name the program folder, so a clean-up deletes a software key only for the agent\'s own install', () => {
    const blocks = uninstallBlocks({ key: 'by-name', name: 'AIM 1.0.0' }, { key: 'by-folder', name: 'Something', uninstall: `"${PROGRAM}\\Uninstall AIM.exe"` });
    assert.deepEqual(aimUninstallEntries(blocks, PROGRAM).map((entry) => [entry.keyName, entry.here]), [['by-name', false], ['by-folder', true]]);
  });

  it('are removed with their software key only when they name the program folder', async () => {
    const { world, deps } = makeWorld();
    world.put(`${PROGRAM}\\AIM.exe`, Buffer.alloc(10));
    world.uninstall = [
      { keyName: 'by-name', values: [{ name: 'DisplayName', type: 'REG_SZ', data: 'AIM 1.0.0' }] },
      { keyName: 'by-folder', values: [{ name: 'DisplayName', type: 'REG_SZ', data: 'AIM 1.0.1' }, { name: 'InstallLocation', type: 'REG_SZ', data: PROGRAM }] },
    ];
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.ok(world.deleted.includes(String.raw`key HKCU\Software\by-folder`), world.deleted.join(' / '));
    assert.ok(!world.deleted.includes(String.raw`key HKCU\Software\by-name`), 'a name alone is no proof the key is the agent\'s');
    assert.ok(world.deleted.includes(`key ${UNINSTALL_KEY}\\by-name`), 'the uninstall entry itself is removed');
  });
});

describe('what the clean-up reaches', () => {
  it('removes the Start menu link when it removed the install by hand, and says so', async () => {
    const { world, deps } = makeWorld({ uninstallDoesNothing: true });
    world.put(LINK, Buffer.alloc(5));
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(!world.files.has(lower(LINK)));
    assert.match(joined(world), /cleanup: removed the Start menu link/);
  });

  it('ends the uninstaller\'s own copy in the temp folder when the uninstaller did not finish, by its path, and not a program of another name', async () => {
    const { world, deps } = makeWorld({ uninstallDoesNothing: true, leavesCopy: true });
    world.processes.push({ pid: 701, name: 'Un_A.exe', path: String.raw`C:\Other\Un_A.exe` });
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.calls.includes('end 700'));
    assert.ok(!world.calls.includes('end 701'));
    assert.match(joined(world), /ended Un_A\.exe pid 700 \(the uninstaller's own copy/);
  });

  it('finds the copies by the folder NSIS makes for them: ~nsu*.tmp under the temp folder, a program named Un_*.exe', () => {
    const list = [
      { pid: 1, name: 'Un_A.exe', path: `${TEMP_DIR}\\~nsuA.tmp\\Un_A.exe` },
      { pid: 2, name: 'Un_A.exe', path: `${TEMP_DIR.toLowerCase()}\\~nsuB.tmp\\un_b.exe` },
      { pid: 3, name: 'x.exe', path: `${TEMP_DIR}\\~nsuA.tmp\\x.exe` },
      { pid: 4, name: 'Un_A.exe', path: String.raw`C:\Other\~nsuA.tmp\Un_A.exe` },
      { pid: 5, name: 'Un_A.exe', path: null },
    ];
    assert.deepEqual(uninstallerCopiesOf(list, TEMP_DIR).map((p) => p.pid), [1, 2]);
    assert.deepEqual(uninstallerCopiesOf(list, undefined), []);
  });
});

describe('the first start', () => {
  it('waits up to 15 seconds for AIM\'s process to appear (Run AIM goes through the shell) and fails after that', async () => {
    const late = makeWorld({ aimAppearsAfterMs: 8000 });
    assert.equal(await runInstallCheck(late.deps), 0, joined(late.world));
    const never = makeWorld({ aimAppearsAfterMs: Infinity });
    assert.equal(await runInstallCheck(never.deps), 1);
    assert.match(lastLine(never.world), /step 'new install: AIM started': AIM is not running: "Run AIM" did not start it within 15 s/);
  });

  it('judges a desktop.json that was there before the check only when the check\'s install changed it', async () => {
    const same = makeWorld();
    same.world.put(`${DATA}\\desktop.json`, Buffer.from(JSON.stringify({ webPort: 8000, startAtSignIn: true })));
    assert.equal(await runInstallCheck(same.deps), 1);
    assert.match(lastLine(same.world), /step 'new install: AIM started': .*desktop\.json is the same as before the check/);
    const changed = makeWorld();
    changed.world.put(`${DATA}\\desktop.json`, Buffer.from(JSON.stringify({ webPort: 8001, startAtSignIn: false })));
    assert.equal(await runInstallCheck(changed.deps), 0, joined(changed.world));
    assert.match(joined(changed.world), /desktop\.json was there before the check and changed/);
  });
});

describe('what a failure prints', () => {
  it('lists the installer\'s and AIM\'s windows with every control after a failure that is not the drive\'s own', async () => {
    const { world, deps } = makeWorld({ record: (leftOut) => Buffer.from(recordBytes(leftOut).toString('latin1').replaceAll('\r\n', '\n'), 'latin1') });
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.calls.includes('dump windows'));
    assert.ok(joined(world).includes('install check: drive dump: window\t1\t#32770\tAIM Setup: Completed'));
    assert.ok(joined(world).includes('install check: drive dump: control\tButton\tRun AIM\tchecked=1\tenabled=1'));
  });

  it('does not ask for a second dump when the drive script wrote its own', async () => {
    const { world, deps } = makeWorld({ driveFails: () => true, driveText: () => [['error', 'boom'], ['dump', 'window', 5, '#32770', 'AIM Setup: Installing']] });
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(!world.calls.includes('dump windows'));
    assert.ok(joined(world).includes('drive dump: window\t5\t#32770'));
  });
});

// ── the state file written whole, an unreadable one, the long form of TEMP ───────────────────────────────────────────────────────────────────────────────────────

describe('the state file', () => {
  const realState = async (body) => {
    const root = await mkdtemp(path.join(tmpdir(), 'install-check-state-'));
    try {
      await body(root, realDeps({ env: {}, installer: INSTALLER, workDir: WORK, expected: EXPECTED, root }).state);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it('is written to a temp file in its own folder and then renamed over it, so a kill mid-write cannot leave half of it', async () => {
    const calls = [];
    await writeAtomic(String.raw`C:\ws\.aim-install-check.json`, '{"a":1}\n', {
      writeFile: async (file, text) => calls.push(['write', file, text]),
      rename: async (from, to) => calls.push(['rename', from, to]),
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'write');
    assert.notEqual(calls[0][1], String.raw`C:\ws\.aim-install-check.json`);
    assert.ok(calls[0][1].startsWith(String.raw`C:\ws\.aim-install-check.json.`) && calls[0][1].endsWith('.tmp'), calls[0][1]);
    assert.deepEqual(calls[1], ['rename', calls[0][1], String.raw`C:\ws\.aim-install-check.json`]);
  });

  it('waits half a second and renames once more when Windows refuses the rename (EPERM or EBUSY: a virus scanner or an indexer holds the file), and fails as before when the second try fails or the error is another', async () => {
    const file = String.raw`C:\ws\.aim-install-check.json`;
    for (const code of ['EPERM', 'EBUSY']) {
      const calls = [];
      let renames = 0;
      await writeAtomic(file, '{}\n', {
        writeFile: async () => calls.push('write'),
        rename: async () => {
          calls.push('rename');
          renames += 1;
          if (renames === 1) throw Object.assign(new Error(code), { code });
        },
        sleep: async (ms) => calls.push(`sleep ${ms}`),
      });
      assert.deepEqual(calls, ['write', 'rename', 'sleep 500', 'rename'], code);
    }
    const twice = [];
    const busy = Object.assign(new Error('still held'), { code: 'EBUSY' });
    await assert.rejects(
      writeAtomic(file, '{}\n', { writeFile: async () => twice.push('write'), rename: async () => (twice.push('rename'), Promise.reject(busy)), sleep: async (ms) => twice.push(`sleep ${ms}`) }),
      /still held/,
    );
    assert.deepEqual(twice, ['write', 'rename', 'sleep 500', 'rename'], 'one retry, not more');
    const other = [];
    await assert.rejects(
      writeAtomic(file, '{}\n', { writeFile: async () => other.push('write'), rename: async () => (other.push('rename'), Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))), sleep: async () => other.push('sleep') }),
      /gone/,
    );
    assert.deepEqual(other, ['write', 'rename'], 'no wait and no retry for another error');
  });

  it('reads back what was written, leaves no temp file, and is not disturbed by a half-written temp file left by a kill', async () => {
    await realState(async (root, state) => {
      await writeFile(path.join(root, `${STATE_FILE}.999.tmp`), '{"installer":"C:\\x');
      await state.write({ installer: INSTALLER, dataBefore: ['a'] });
      await state.write({ installer: INSTALLER, dataBefore: null });
      assert.deepEqual(await state.read(), { installer: INSTALLER, dataBefore: null });
      assert.deepEqual((await readdir(root)).filter((name) => !name.endsWith('.999.tmp')), [STATE_FILE]);
      await state.clear();
      assert.equal(await state.read(), undefined);
    });
  });

  it('is read as unreadable, not as nothing, when it is there and cannot be parsed or is not the shape the check writes', async () => {
    await realState(async (root, state) => {
      assert.equal(await state.read(), undefined, 'no file: nothing');
      for (const bad of ['{"installer":"C:\\x', '', 'null', '[]', '{}', '{"installer":1,"dataBefore":null}', '{"installer":"x","dataBefore":"no"}']) {
        await writeFile(path.join(root, STATE_FILE), bad);
        assert.deepEqual(await state.read(), { unreadable: true }, JSON.stringify(bad));
      }
    });
  });

  it('is cleaned up by the known paths and names when --clean finds it unreadable: the install, the entry, AIM, the installer by its file name, the whole data folder, and says so', async () => {
    const { world, deps } = leftBehindWorld({}, ['mine.txt']);
    world.stateData = { unreadable: true };
    world.processes.push({ pid: 800, name: 'AIM-1.19.18-win-x64-setup.exe', path: String.raw`C:\somewhere\AIM-1.19.18-win-x64-setup.exe` }, { pid: 801, name: 'other-setup.exe', path: String.raw`C:\somewhere\other-setup.exe` });
    assert.equal(await runClean(deps), 0, joined(world));
    assert.match(joined(world), /clean: the state file is there but cannot be read: .*cleans up by the known paths and names/);
    assert.ok(!world.files.has(lower(PROGRAM)) && !world.files.has(lower(DATA)), 'the install and the whole data folder are gone');
    assert.deepEqual([world.uninstall, world.run, world.approved], [[], undefined, undefined]);
    assert.ok(world.calls.includes('end 800') && !world.calls.includes('end 801'), 'the installer is found by its file name, nothing else');
    assert.ok(!world.calls.includes('close windows'), 'no installer path is known to close windows by');
    assert.equal(world.stateData, undefined, 'the unreadable file is removed once the PC is clean');
  });

  it('keeps an unreadable state file when the clean-up could not finish', async () => {
    const { world, deps } = leftBehindWorld();
    world.stateData = { unreadable: true };
    const remove = deps.fs.remove;
    deps.fs.remove = async (p) => {
      if (lower(p) === lower(DATA)) throw new Error('EBUSY');
      return remove(p);
    };
    assert.equal(await runClean(deps), 1);
    assert.deepEqual(world.stateData, { unreadable: true });
  });
});

describe('the temp folder in its long form', () => {
  const SHORT = String.raw`C:\Users\JENKIN~1\AppData\Local\Temp`;

  it('is worked out once by realDeps, from the short form the environment may hold', () => {
    const asked = [];
    const deps = realDeps({ env: { TEMP: SHORT }, installer: INSTALLER, workDir: WORK, expected: EXPECTED, realpath: (folder) => (asked.push(folder), TEMP_DIR) });
    assert.equal(deps.tempFolder, TEMP_DIR);
    assert.deepEqual(asked, [SHORT]);
    assert.equal(realDeps({ env: { TMP: SHORT }, installer: INSTALLER, workDir: WORK, expected: EXPECTED, realpath: () => TEMP_DIR }).tempFolder, TEMP_DIR, 'TMP when there is no TEMP');
  });

  it('is the folder as the environment says it when it cannot be resolved, and none without a folder', () => {
    const broken = realDeps({ env: { TEMP: SHORT }, installer: INSTALLER, workDir: WORK, expected: EXPECTED, realpath: () => { throw new Error('ENOENT'); } });
    assert.equal(broken.tempFolder, SHORT);
    assert.equal(realDeps({ env: {}, installer: INSTALLER, workDir: WORK, expected: EXPECTED }).tempFolder, undefined);
  });

  it('says in one line that the folder is used as given when it cannot be resolved, so a missed copy of the uninstaller is explained, and says nothing when it can', () => {
    const lines = [];
    const log = (line) => lines.push(line);
    realDeps({ env: { TEMP: SHORT }, installer: INSTALLER, workDir: WORK, expected: EXPECTED, realpath: () => { throw new Error('ENOENT: no such file'); }, log });
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith('install check: ') && lines[0].includes(SHORT) && lines[0].includes('ENOENT: no such file') && lines[0].includes('used as given'), lines[0]);
    realDeps({ env: { TEMP: SHORT }, installer: INSTALLER, workDir: WORK, expected: EXPECTED, realpath: () => TEMP_DIR, log });
    realDeps({ env: {}, installer: INSTALLER, workDir: WORK, expected: EXPECTED, log });
    assert.equal(lines.length, 1, 'no line when the folder resolves or there is none');
  });

  it('keeps the state file and its temp files out of git', () => {
    const ignored = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8').split(/\r?\n/);
    assert.ok(ignored.includes(`${STATE_FILE}*`), 'the pattern covers the file and its .<pid>.tmp');
  });

  it('is what the clean-up matches the uninstaller\'s copy against (the process list gives the long form)', async () => {
    const { world, deps } = makeWorld({ uninstallDoesNothing: true, leavesCopy: true });
    deps.env = { ...deps.env, TEMP: SHORT };
    deps.tempFolder = TEMP_DIR;
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.calls.includes('end 700'), 'the copy at the long path is ended although TEMP says JENKIN~1');
  });
});

// ── the drive when the title never changes, pages are told by controls; a problem is recorded and the check goes on ──────────────────────────────────────────────────────

describe('what the drive script recorded and went on from', () => {
  it('is read from its problem, treeinfo and note lines', () => {
    const result = parseDriveResult(resultText(['started', 5], ['note', 'the components page is recognised by its tree'], ['treeinfo', 'count', 0], ['treeinfo', 'open', 'OpenProcess(pid 5) gave 0x0, last error 5'], ['problem', 'the components tree reads no line (TVM_GETITEMSTATE found no item)'], ['problem', 'the box of the line \'dnglab\' (the page has no line)']));
    assert.deepEqual(result.notes, ['the components page is recognised by its tree']);
    assert.deepEqual(result.treeInfo, ['count\t0', 'open\tOpenProcess(pid 5) gave 0x0, last error 5']);
    assert.equal(result.problems.length, 2);
  });

  it('is listed first among what a drive is judged by, whole or stopped', () => {
    const result = parseDriveResult(resultText(...goodNewLines(), ['problem', 'the box \'Run AIM\' (could not be set)']));
    assert.equal(driveProblems(result, DRIVES.new, EXPECTED)[0], 'the drive script recorded: the box \'Run AIM\' (could not be set)');
    const stopped = parseDriveResult(resultText(['problem', 'the Finish page was not reached (x)'], ['error', 'the installer\'s finish page did not appear within 1010 seconds']));
    assert.deepEqual(driveProblems(stopped, DRIVES.new, EXPECTED), ['the drive script recorded: the Finish page was not reached (x)', 'the drive script stopped: the installer\'s finish page did not appear within 1010 seconds']);
  });
});

/** The lines of a drive in which the tree read nothing and the script said so, as the installer would show it. */
const treeReadsNothing = (kind, lines) => [
  ...lines.filter((line) => line[0] !== 'tree' && line[0] !== 'desc'),
  ['treeinfo', 'count', 9],
  ['treeinfo', 'open', 'OpenProcess(pid 4242) gave 0x0, last error 5'],
  ['problem', 'the installer\'s memory could not be used to read the tree\'s text (the installer\'s process could not be opened (5))'],
  ['problem', 'the box of the line \'dnglab\' (the page has no line \'dnglab\')'],
];

describe('the check goes on past a problem it recorded and lists every one at the end', () => {
  it('goes on from a tree that reads nothing: the install with its defaults, the record, the entry, the size, the upgrade and the uninstall are all looked at, and the verdict is red with every problem', async () => {
    const { world, deps } = makeWorld({ driveText: treeReadsNothing });
    assert.equal(await runInstallCheck(deps), 1);
    const text = joined(world);
    assert.match(text, /new install: tree fact: count, 9/);
    assert.match(text, /new install: tree fact: open, OpenProcess\(pid 4242\) gave 0x0, last error 5/);
    assert.match(text, /PROBLEM at step 'new install: the drive': the drive script recorded: the installer's memory could not be used/);
    for (const later of ['new install: AIM.exe is there', 'new install: the start entry is on', 'new install: per user', 'new install: EstimatedSize', 'AIM started', 'AIM quit', 'upgrade: AIM.exe is there', 'uninstall: the program folder']) assert.ok(text.includes(later), later);
    assert.match(lastLine(world), /^install check FAILED at step 'new install: the drive': .* \(and \d+ more recorded, all listed above\)$/);
    assert.ok(!world.files.has(lower(PROGRAM)) && !world.files.has(lower(DATA)), 'the PC is clean');
  });

  it('stops where it cannot go on (the Finish page never comes), keeps what the script recorded before it, and cleans up', async () => {
    const { world, deps } = makeWorld({
      driveFails: () => true,
      driveText: () => [['started', 1], ['problem', 'the Finish page was not reached (the installer\'s finish page did not appear within 1010 seconds (the window showed: the progress page))'], ['error', 'the installer\'s finish page did not appear within 1010 seconds'], ['dump', 'window', 5, '#32770', 'AIM Setup ']],
    });
    assert.equal(await runInstallCheck(deps), 1);
    const text = joined(world);
    assert.match(text, /PROBLEM at step 'new install: the drive': the drive script recorded: the Finish page was not reached/);
    assert.match(lastLine(world), /FAILED at step 'new install: the drive': the drive script recorded: the Finish page was not reached .*\(and 1 more recorded, all listed above\)$/);
    assert.match(text, /problem 2 of 2, at step 'new install: the drive': the drive script stopped:/);
    assert.ok(!text.includes('new install: AIM.exe is there'), 'nothing after the stop was judged');
  });

  it('keeps a failure of its own read of the installer\'s token in the log (the process may have ended first)', async () => {
    const { world, deps } = makeWorld();
    deps.processes.elevationOf = async () => {
      throw new Error('exit 0, it printed \'-1 OpenProcess failed, error 87\' and \'\'');
    };
    await runInstallCheck(deps);
    assert.match(joined(world), /watch: the installer's token could not be read: exit 0, it printed '-1 OpenProcess failed, error 87'/);
  });
});

describe('the real read of the installer\'s token says why it failed', () => {
  const depsWith = (answers) => realDeps({ env: {}, installer: INSTALLER, workDir: WORK, expected: EXPECTED, capture: async () => answers });

  it('answers true, false, and throws the program\'s own words for a token it could not read', async () => {
    assert.equal(await depsWith({ code: 0, stdout: '1\r\n', stderr: '' }).processes.elevationOf(10), true);
    assert.equal(await depsWith({ code: 0, stdout: '0\r\n', stderr: '' }).processes.elevationOf(10), false);
    await assert.rejects(depsWith({ code: 0, stdout: '-1\r\nOpenProcess failed, error 87\r\n', stderr: '' }).processes.elevationOf(10), /exit 0, it printed '-1 OpenProcess failed, error 87'/);
    await assert.rejects(depsWith({ code: 1, stdout: '', stderr: 'Add-Type : error CS1002\r\n' }).processes.elevationOf(10), /exit 1, it printed '' and 'Add-Type : error CS1002'/);
  });

  it('asks the script to print the reason after -1', () => {
    const script = elevationScript(7);
    assert.ok(script.includes('public static string Why'));
    for (const why of ['OpenProcess failed', 'OpenProcessToken failed', 'GetTokenInformation failed']) assert.ok(script.includes(why), why);
    assert.match(script, /if \(\$answer -lt 0\) \{ \[AimElevation\]::Why \}/);
  });
});

// ── a hung installer, a page that is not pressed blind, one dump per drive ───────────────────────────────────────────────────────────────────────────────────

describe('a drive that stops ends the installer it started and nothing else', () => {
  it('ends the installer of the drive by its pid and path before anything else, then stops with every recorded problem, and starts no second installer', async () => {
    let made;
    const { world, deps } = makeWorld({
      driveFails: () => true,
      driveText: () => {
        made.stray = { pid: 321, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER }; // the installer the drive started: it is there when the drive stops, not before it starts
        return [['started', 321], ['problem', 'a soft thing'], ['error', 'the installer window did not close within 90 seconds of Finish (Error)'], ['dump', 'window', 5, '#32770', 'AIM Setup ']];
      },
    });
    made = world;
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.calls.includes('end 321'));
    assert.ok(world.calls.indexOf('end 321') < world.calls.indexOf('close windows'), 'before the clean-up: no next step sees it');
    assert.ok(joined(world).includes('drive: ended AIM-1.19.18-win-x64-setup.exe pid 321 (the installer this drive started, still open)'));
    assert.match(lastLine(world), /the drive script recorded: a soft thing.*\(and 1 more recorded/);
    assert.match(joined(world), /problem 2 of 2, at step 'new install: the drive': the drive script stopped: the installer window did not close within 90 seconds of Finish/);
    assert.ok(!joined(world).includes('install check: upgrade:'), 'the upgrade\'s installer never started');
  });

  it('does not end a process that is not the drive\'s installer: another pid, or another program with that pid', async () => {
    const { world, deps } = makeWorld({ driveFails: () => true, driveText: () => [['started', 321], ['error', 'boom']] });
    world.stray = { pid: 322, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER };
    world.processes.push({ pid: 321, name: 'other.exe', path: String.raw`C:\Other\other.exe` });
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(!world.calls.includes('end 321'), 'pid 321 is another program');
    assert.ok(world.calls.includes('end 322'), 'only the clean-up ends the stray installer, by its path');
    assert.ok(world.calls.indexOf('end 322') > world.calls.indexOf('close windows'));
  });
});

describe('the windows are dumped once per drive', () => {
  it('dumps again for a later drive that is stopped, even when an earlier problem was dumped', async () => {
    const { world, deps } = makeWorld({
      record: (leftOut) => Buffer.from(recordBytes(leftOut).toString('latin1').replaceAll('\r\n', '\n'), 'latin1'),
      driveFails: (kind) => kind === 'upgrade',
      driveText: (kind, lines) => (kind === 'upgrade' ? [['started', 1], ['error', 'the installer\'s finish page did not appear within 1210 seconds']] : lines),
    });
    assert.equal(await runInstallCheck(deps), 1);
    assert.equal(world.calls.filter((call) => call === 'dump windows').length, 2, 'one for the first drive\'s later problem, one for the second drive\'s stop');
  });

  it('counts both dumps in the worst case', () => {
    assert.equal(PHASE_SECONDS.newInstall, BOUNDS.installerEnd + driveSeconds(BOUNDS.newInstall) + BOUNDS.installerEnd + BOUNDS.tail + BOUNDS.appear + BOUNDS.firstStart + BOUNDS.quit + BOUNDS.quitSettle + BOUNDS.dump + BOUNDS.reads);
    assert.ok(PHASE_SECONDS.cleanup >= BOUNDS.close + BOUNDS.quit + BOUNDS.cleanupUninstall + BOUNDS.dump);
  });
});

// ── the installer's own process ends before anything else runs ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe("the installer's own process, after its window closed", () => {
  it('is waited for after each drive: the check says how long after the window closed it ended, and the next installer starts only after', async () => {
    const { world, deps } = makeWorld({ lingers: (kind) => (kind === 'new' ? 4000 : 2000) });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    const text = joined(world);
    assert.match(text, /install check: new install: the installer's process was still running when its window closed and ended between 3\.0 and 4\.0 s after the drive returned \(the first look took 0\.0 s\)/);
    assert.match(text, /install check: upgrade: the installer's process was still running when its window closed and ended between 1\.0 and 2\.0 s after the drive returned/);
    const upgrade = world.driveStarts.find((start) => start.kind === 'upgrade');
    const first = world.driveStarts.find((start) => start.kind === 'new');
    assert.equal(upgrade.lingering, false, 'the upgrade started with no installer of the check running');
    assert.ok(upgrade.at - first.at >= 1000 + 4000, 'the upgrade started no sooner than the first installer ended');
    assert.ok(text.indexOf("new install: the installer's process was still running") < text.indexOf('new install: the record holds'), 'before anything else of the install is looked at');
  });

  it('says it too when the process was already gone at the first look (the watch\'s last sample comes first, so the fake clock shows a second), and goes on', async () => {
    const { world, deps } = makeWorld();
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /new install: the installer's process was already gone when its window closed \(the check's first look, 1\.0 to 1\.0 s after the drive returned, found nothing\)/);
    assert.match(joined(world), /upgrade: the installer's process was already gone when its window closed/);
  });

  it('is a recorded problem when it never ends: it is ended by its exact pid and path at the bound, the line says so, and no second installer starts beside it', async () => {
    const { world, deps } = makeWorld({ lingers: (kind) => (kind === 'new' ? Infinity : undefined) });
    world.processes.push({ pid: 4243, name: 'setup.exe', path: String.raw`C:\Other\setup.exe` });
    assert.equal(await runInstallCheck(deps), 1);
    const text = joined(world);
    assert.match(text, /PROBLEM at step 'new install: the installer's process': the installer's process \(AIM-1\.19\.18-win-x64-setup.exe pid 4242\) was still running: it is ended by its pid and path, so that no later installer starts beside it; 12[01]\.\d s after the drive returned, at the bound of 120 s/);
    assert.ok(text.includes('drive: ended AIM-1.19.18-win-x64-setup.exe pid 4242 (the installer this drive started, still running at the bound)'), text);
    assert.ok(world.calls.includes('end 4242') && !world.calls.includes('end 4243'), 'by exact pid and path: another program is not touched');
    assert.match(lastLine(world), /FAILED at step 'new install: the installer's process': .*still running/);
    const upgrade = world.driveStarts.find((start) => start.kind === 'upgrade');
    assert.equal(upgrade.lingering, false);
    assert.ok(upgrade.at >= world.driveStarts[0].at + 1000 + BOUNDS.installerEnd * 1000, 'the upgrade waited for the bound');
  });

  it('keeps the bound arithmetic: each drive has one wait of installerEnd in its phase, and a run in which every installer lingers to the bound ends inside the check\'s worst case', async () => {
    assert.equal(BOUNDS.installerEnd, 120);
    assert.equal(PHASE_SECONDS.newInstall, BOUNDS.installerEnd + driveSeconds(BOUNDS.newInstall) + BOUNDS.installerEnd + BOUNDS.tail + BOUNDS.appear + BOUNDS.firstStart + BOUNDS.quit + BOUNDS.quitSettle + BOUNDS.dump + BOUNDS.reads);
    assert.equal(PHASE_SECONDS.upgrade, BOUNDS.installerEnd + driveSeconds(BOUNDS.upgradeInstall) + BOUNDS.installerEnd + BOUNDS.tail + BOUNDS.poll + BOUNDS.reads);
    const { world, deps } = makeWorld({ lingers: () => Infinity });
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.clock <= WORST_CASE_SECONDS * 1000, `${world.clock / 1000} s is within the worst case of ${WORST_CASE_SECONDS} s`);
    assert.equal([...joined(world).matchAll(/PROBLEM at step '(?:new install|upgrade): the installer's process'/g)].length, 2, 'both installers were ended at the bound');
  });
});

describe('no AIM installer runs when the upgrade starts', () => {
  const FOREIGN = { pid: 321, name: 'AIM-1.18.0-win-x64-setup.exe', path: String.raw`C:\Users\ci-agent\Downloads\AIM-1.18.0-win-x64-setup.exe` };

  it('is said when none runs (the usual case), and the upgrade goes on', async () => {
    const { world, deps } = makeWorld();
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /install check: upgrade: no AIM installer or uninstaller is running/);
  });

  it('waits for another AIM installer that is running, names it, says when it ended, never ends it, and starts the upgrade only after', async () => {
    const { world, deps } = makeWorld({
      afterInstall: (w, kind) => {
        if (kind !== 'new') return;
        w.stray = FOREIGN;
        w.at(40_000, () => w.end(FOREIGN.pid)); // AIM's first start and its quit take about 22 s of the fake clock: it is still there when the upgrade is about to start
      },
    });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    const text = joined(world);
    assert.match(text, /install check: upgrade: an AIM installer is running before the upgrade starts \(AIM-1\.18\.0-win-x64-setup.exe pid 321\): waiting up to 120 s for it to end; the check did not start it and does not end it/);
    assert.match(text, /install check: upgrade: AIM-1\.18\.0-win-x64-setup.exe pid 321 ended \d+\.\d s later/);
    assert.ok(!world.calls.includes('end 321'), 'a program the check did not start is not ended');
    const upgrade = world.driveStarts.find((start) => start.kind === 'upgrade');
    assert.ok(upgrade.at >= world.driveStarts[0].at + 1000 + 40_000, 'the upgrade started after the other installer ended');
  });

  it('stops the check when it does not end within the bound: no upgrade starts beside it, the installer is not ended, the problem is named', async () => {
    const { world, deps } = makeWorld({
      afterInstall: (w, kind) => {
        if (kind === 'new') w.stray = FOREIGN;
      },
    });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /^install check FAILED at step 'upgrade: no other installer runs': AIM-1\.18\.0-win-x64-setup.exe pid 321 was still running 12\d\.\d s later: the upgrade does not start beside another installer/);
    assert.equal(world.driveStarts.filter((start) => start.kind === 'upgrade').length, 0, 'the upgrade\'s installer never started');
    assert.ok(!world.calls.includes('end 321'));
    assert.ok(!world.files.has(lower(PROGRAM)), 'the clean-up still removed the install');
  });

  it('counts an uninstaller as an installer: this install\'s own, and the copy NSIS runs from the temp folder (Au_.exe or Un_*.exe), but not an AIM that runs or another program', () => {
    const uninstaller = UNINSTALLER;
    const list = [
      { pid: 1, name: 'AIM-1.19.18-win-x64-setup.exe', path: INSTALLER },
      { pid: 2, name: 'Uninstall AIM.exe', path: uninstaller },
      { pid: 3, name: 'Au_.exe', path: String.raw`${TEMP_DIR}\~nsu.tmp\Au_.exe`, commandLine: COPY.commandLine },
      { pid: 4, name: 'Un_A.exe', path: String.raw`${TEMP_DIR}\~nsuA.tmp\Un_A.exe`, commandLine: `"x" _?=${PROGRAM}` },
      ...FOREIGN_COPIES,
      { pid: 5, name: 'AIM.exe', path: EXE },
      { pid: 6, name: 'Au_.exe', path: String.raw`C:\Other\~nsu.tmp\Au_.exe` },
      { pid: 7, name: 'AIM-setup.exe', path: null },
      { pid: 8, name: 'Uninstall Other.exe', path: String.raw`C:\Other\Uninstall Other.exe` },
    ];
    assert.deepEqual(installersIn(list, { uninstaller, temp: TEMP_DIR, program: PROGRAM }).map((process) => process.pid), [1, 2, 3, 4], 'another NSIS program\'s copy (another _?=, none, no command line) is not AIM\'s');
    assert.deepEqual(installersIn(list, { uninstaller, temp: undefined, program: PROGRAM }).map((process) => process.pid), [1, 2]);
  });

  it('counts the bound once more in the upgrade\'s phase, and once in the uninstall\'s, and the stage has the minutes of the sum', () => {
    assert.equal(PHASE_SECONDS.upgrade, BOUNDS.installerEnd + driveSeconds(BOUNDS.upgradeInstall) + BOUNDS.installerEnd + BOUNDS.tail + BOUNDS.poll + BOUNDS.reads);
    assert.deepEqual([PHASE_SECONDS.silentUpdate, PHASE_SECONDS.restartUpdate], [3755, 2380], 'the two updates have the longer waits for the stop and the installer');
    assert.equal(WORST_CASE_SECONDS, 12_325);
    assert.equal(INSTALL_CHECK_MINUTES, 207);
  });

  it('is told to the reader of the testing manual: its sentence has the minutes of the check\'s own table', () => {
    const manual = readFileSync(path.join(import.meta.dirname, '..', 'docs', 'testing.md'), 'utf8').replaceAll(/\s+/g, ' ');
    const sentence = `The whole install check is bounded at ${INSTALL_CHECK_MINUTES} minutes.`;
    assert.ok(manual.includes(sentence), `docs/testing.md must say "${sentence}": the install check's bound moved with the table in scripts/install-check.mjs, so change the number in that sentence of the manual to ${INSTALL_CHECK_MINUTES}`);
  });
});

describe("the uninstaller's own copy, after the uninstaller returned", () => {
  it('is waited for by its path: the check says how long after the uninstaller returned it ended, and then judges the uninstall', async () => {
    const { world, deps } = makeWorld({ copyLingersMs: 20_000 });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /install check: uninstall: the uninstaller's own copy \(Au_\.exe pid 710\) ended 20\.0 s after the uninstaller returned/);
    assert.match(joined(world), /uninstall: the program folder, the uninstall entry, the desktop shortcut and the start entry are gone/);
  });

  it('says so when no copy ran when the check looked', async () => {
    const { world, deps } = makeWorld();
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /install check: uninstall: no copy of the uninstaller was running when the check looked, \d+\.\d s after the uninstaller returned/);
  });

  it('is a recorded problem when it never ends: ended by its path at the bound, and a program of another path is not touched', async () => {
    const { world, deps } = makeWorld({ copyLingersMs: Infinity });
    world.processes.push({ pid: 711, name: 'Au_.exe', path: String.raw`C:\Other\~nsu.tmp\Au_.exe` });
    assert.equal(await runInstallCheck(deps), 1);
    const text = joined(world);
    assert.match(text, /PROBLEM at step 'uninstall: the uninstaller's own copy': the uninstaller's own copy \(Au_\.exe pid 710\) was last seen running before the bound of 120 s, 1[23]\d\.\d s after the uninstaller returned: it was found at the last read and was ended by its pid and path/);
    assert.ok(text.includes("uninstall: ended Au_.exe pid 710 (the uninstaller's own copy, still running at the bound)"), text);
    assert.ok(world.calls.includes('end 710') && !world.calls.includes('end 711'));
  });

  describe('at the bound, the list is read once more and only what is in that read is ended', () => {
    /** Wraps the world's list: from the look at the bound on, the second read that finds pid 710 (the one after the last look) is given by `final(list)`. */
    const withFinalRead = (world, deps, final) => {
      const list = deps.processes.list;
      let firstSeen;
      let atBound = 0;
      deps.processes.list = async () => {
        const all = await list();
        if (!all.some((process) => process.pid === COPY.pid)) return all;
        firstSeen ??= world.clock;
        if (world.clock < firstSeen + 120_000) return all;
        atBound += 1;
        return atBound === 2 ? final(all) : all;
      };
    };

    it('does not end a pid that now belongs to another program: the problem says it had ended, and nothing is ended', async () => {
      const { world, deps } = makeWorld({ copyLingersMs: Infinity });
      withFinalRead(world, deps, (all) => all.map((process) => (process.pid === COPY.pid ? { pid: COPY.pid, name: 'notepad.exe', path: String.raw`C:\Windows\notepad.exe`, commandLine: null } : process)));
      assert.equal(await runInstallCheck(deps), 1);
      const text = joined(world);
      assert.match(text, /PROBLEM at step 'uninstall: the uninstaller's own copy': the uninstaller's own copy \(Au_\.exe pid 710\) was last seen running before the bound of 120 s, 1[23]\d\.\d s after the uninstaller returned: it had ended by the last read, and nothing is ended/);
      assert.ok(!world.calls.includes('end 710'), 'the pid of the last look is another program\'s now');
      assert.ok(!text.includes('uninstall: ended'), 'nothing is said to be ended');
    });

    it('does not end a pid whose copy no longer carries this install\'s _?= (the same pid and path, another program\'s uninstall)', async () => {
      const { world, deps } = makeWorld({ copyLingersMs: Infinity });
      withFinalRead(world, deps, (all) => all.map((process) => (process.pid === COPY.pid ? { ...COPY, commandLine: `"${COPY.path}" _?=C:\\Program Files\\Other\\` } : process)));
      assert.equal(await runInstallCheck(deps), 1);
      assert.ok(!world.calls.includes('end 710'));
      assert.match(joined(world), /it had ended by the last read, and nothing is ended/);
    });

    it('ends nothing when the last read fails, and says so', async () => {
      const { world, deps } = makeWorld({ copyLingersMs: Infinity });
      withFinalRead(world, deps, () => {
        throw new Error('the process list is unreadable');
      });
      assert.equal(await runInstallCheck(deps), 1);
      assert.ok(!world.calls.includes('end 710'));
      assert.match(joined(world), /was last seen running before the bound of 120 s, 1[23]\d\.\d s after the uninstaller returned: the last read of the process list failed \(the process list is unreadable\), so nothing is known of it and nothing is ended/);
      assert.ok(!joined(world).includes('uninstall: ended'));
    });

    it('says it was found at the last read and ended, when every look inside the wait failed and only the last read found the copy (it was not "ended by the last read")', async () => {
      const { world, deps } = makeWorld({ copyLingersMs: Infinity });
      const list = deps.processes.list;
      let firstSeen;
      let atBound = 0;
      deps.processes.list = async () => {
        const all = await list();
        if (firstSeen === undefined) {
          if (all.some((process) => process.pid === COPY.pid)) firstSeen = world.clock;
          return all;
        }
        if (world.clock >= firstSeen + 120_000) atBound += 1;
        if (atBound === 2) return all;
        throw new Error('the process list is unreadable');
      };
      assert.equal(await runInstallCheck(deps), 1);
      const text = joined(world);
      assert.match(text, /PROBLEM at step 'uninstall: the uninstaller's own copy': the uninstaller's own copy \(Au_\.exe pid 710\) was last seen running before the bound of 120 s, 1[23]\d\.\d s after the uninstaller returned \(the last look inside the wait failed: the process list is unreadable\): it was found at the last read and was ended by its pid and path/);
      assert.ok(world.calls.includes('end 710'));
      assert.ok(!text.includes('it had ended by the last read'), 'the copy was found, so it had not ended');
    });

    it('says it was found at the last read and could not be ended, when the end fails', async () => {
      const { world, deps } = makeWorld({ copyLingersMs: Infinity });
      const end = deps.processes.end;
      deps.processes.end = async (pid) => {
        if (pid === COPY.pid) throw new Error('Access is denied');
        return end(pid);
      };
      assert.equal(await runInstallCheck(deps), 1);
      const text = joined(world);
      assert.match(text, /it was found at the last read and could not be ended \(Au_\.exe pid 710\)/);
      assert.ok(text.includes('uninstall: could not end Au_.exe pid 710 (Access is denied)'));
      assert.ok(!text.includes('was ended by its pid and path'));
    });
  });

  it('is waited for before the uninstaller starts when it runs then (the guard names it), and is no copy "of the uninstall" the uninstall step waits for', async () => {
    const { world, deps } = makeWorld({
      // the restart update's install is the last before the uninstall; the check goes on to the uninstall about a half minute after it, so the copy outlives that
      restart: {
        afterInstall: (w) => {
          w.processes.push(COPY);
          w.at(85_000, () => w.end(COPY.pid));
        },
      },
    });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /uninstall: an AIM installer is running before the uninstall starts \(Au_\.exe pid 710\): waiting up to 120 s for it to end/);
    assert.match(joined(world), /uninstall: Au_\.exe pid 710 ended \d+\.\d s later/);
    assert.match(joined(world), /uninstall: no copy of the uninstaller was running when the check looked/);
  });
});

describe('a window the drive script captured as it first saw it', () => {
  const captured = (kind, lines) => (kind === 'new' ? [...lines, ['note', 'a window of the installer\'s process that no page here knows (no page) was written as it was first seen'], ['dump', 'window', 77, '#32770', 'AIM Setup '], ['dump', 'control', 'Static', 'Verifying installer: 12%', 'checked=', 'enabled=1']] : lines);

  it('is printed with the drive, and a drive that went right is not called dumped for it, so a later problem still dumps the installer\'s and AIM\'s windows', async () => {
    const { world, deps } = makeWorld({ driveText: captured, record: (leftOut) => Buffer.from(recordBytes(leftOut).toString('latin1').replaceAll('\r\n', '\n'), 'latin1') });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(joined(world), /install check: new install: a window of the installer's process that no page here knows \(no page\) was written as it was first seen/);
    assert.match(joined(world), /install check: drive dump: window\t77\t#32770\tAIM Setup /);
    assert.match(joined(world), /drive dump: control\tStatic\tVerifying installer: 12%/);
    assert.ok(world.calls.includes('dump windows'), 'the problem after the drive dumped the windows that are open then');
  });

  it('does not make a later dump of the windows when the drive\'s own problem already dumped them', async () => {
    const { world, deps } = makeWorld({ driveFails: () => true, driveText: () => [['started', 1], ['problem', 'a soft thing'], ['dump', 'window', 5, '#32770', 'AIM Setup ']] });
    await runInstallCheck(deps);
    assert.ok(!world.calls.includes('dump windows'));
  });
});

describe("only a copy of THIS install's uninstaller is waited for or ended", () => {
  it('is told by the copy\'s command line: `_?=<the program folder>` as Windows compares paths, with or without the closing backslash or quote, and not a longer or a deeper folder', () => {
    const folder = PROGRAM;
    const line = (rest) => `"${TEMP_DIR}\\~nsu.tmp\\Au_.exe" ${rest}`;
    for (const rest of [`_?=${folder}\\`, `_?=${folder}`, `_?="${folder}"`, `_?=${folder.toLowerCase()}\\`, `_?=${folder.replaceAll('\\', '/')}`, `_?=${folder}\\ /S`, `_?=${folder} /currentuser /S`]) assert.equal(copyNamesFolder(line(rest), folder), true, rest);
    for (const rest of ['', '_?=', `_?=${folder}2\\`, `_?=${folder} Beta\\`, `_?=${folder}\\resources`, `_?=C:\\Program Files\\Other\\`, `${folder}`]) assert.equal(copyNamesFolder(line(rest), folder), false, rest);
    assert.equal(copyNamesFolder(null, folder), false);
    assert.equal(copyNamesFolder(undefined, folder), false);
  });

  it('keeps `uninstallerCopiesOfInstall` to the copies that carry this install\'s folder', () => {
    const list = [{ pid: 1, name: 'Au_.exe', path: COPY.path, commandLine: COPY.commandLine }, ...FOREIGN_COPIES, { pid: 9, name: 'Au_.exe', path: String.raw`C:\Other\~nsu.tmp\Au_.exe`, commandLine: COPY.commandLine }];
    assert.deepEqual(uninstallerCopiesOfInstall(list, TEMP_DIR, PROGRAM).map((process) => process.pid), [1]);
  });

  it('is not waited for nor ended when it is another NSIS program\'s copy (another _?=, none, no command line), by the uninstall step, the pre-upgrade guard and the clean-up', async () => {
    const { world, deps } = makeWorld({ copyLingersMs: 20_000 });
    world.processes.push(...FOREIGN_COPIES);
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /uninstall: the uninstaller's own copy \(Au_\.exe pid 710\) ended 20\.0 s after the uninstaller returned/);
    assert.match(joined(world), /upgrade: no AIM installer or uninstaller is running/);
    for (const pid of [712, 713, 714]) assert.ok(!world.calls.includes(`end ${pid}`), `pid ${pid} is another program's`);
    assert.ok(world.clock < 300_000, `no wait of 120 s for them: ${world.clock / 1000} s`);
  });

  it('is not ended by the clean-up either: the uninstaller that does nothing leaves the folder, the clean-up ends only the copy that carries this install\'s folder', async () => {
    const { world, deps } = makeWorld({ uninstallDoesNothing: true, leavesCopy: true });
    world.processes.push(...FOREIGN_COPIES);
    assert.equal(await runInstallCheck(deps), 1);
    assert.ok(world.calls.includes('end 700'));
    for (const pid of [712, 713, 714]) assert.ok(!world.calls.includes(`end ${pid}`), `pid ${pid} is another program's`);
  });

  it('waits for nothing and ends nothing when the process list could not be read before the uninstaller ran, and says so', async () => {
    const probe = makeWorld({ copyLingersMs: Infinity });
    let reads = 0;
    let readsAtUninstall;
    const list = probe.deps.processes.list;
    probe.deps.processes.list = async () => {
      reads += 1;
      return list();
    };
    const run = probe.deps.run;
    probe.deps.run = async (file, args, options) => {
      if (file === UNINSTALLER && readsAtUninstall === undefined) readsAtUninstall = reads;
      return run(file, args, options);
    };
    await runInstallCheck(probe.deps);
    assert.ok(readsAtUninstall > 0);
    const { world, deps } = makeWorld({ copyLingersMs: Infinity });
    let count = 0;
    const read = deps.processes.list;
    deps.processes.list = async () => {
      count += 1;
      if (count === readsAtUninstall) throw new Error('the process list is unreadable');
      return read();
    };
    await runInstallCheck(deps);
    assert.match(joined(world), /uninstall: the process list could not be read before the uninstaller ran \(the process list is unreadable\): its own copy is not waited for, and nothing is ended/);
    assert.ok(!world.calls.includes('end 710'), 'the copy running now is not taken for a new one');
    assert.ok(!/PROBLEM at step 'uninstall: the uninstaller's own copy'/.test(joined(world)));
  });
});

describe("the end of the installer's process is told from the script's own fact and bracketed by the looks", () => {
  it('reads the script\'s `closedproc` line (1: the process still existed when the window closed, 0: it was gone) and keeps it with the drive', () => {
    assert.ok(DRIVE_LINE_KINDS.includes('closedproc'));
    assert.equal(parseDriveResult(resultText(['started', 5], ['closed', 2], ['closedproc', 1])).closedProc, 1);
    assert.equal(parseDriveResult(resultText(['closedproc', 0])).closedProc, 0);
    assert.equal(parseDriveResult('').closedProc, undefined);
  });

  it('says "already gone" only when the script saw it gone and the first look found nothing, and otherwise says between which two looks it ended, and how long the first look took', () => {
    const looks = (first, lastAliveStart, firstGoneEnd) => ({ first, lastAliveStart, firstGoneEnd });
    const from = 1000;
    assert.equal(installerEndWords('upgrade', { closedProc: 0, looks: looks({ start: 3000, end: 5500 }, undefined, 5500), from }), "upgrade: the installer's process was already gone when its window closed (the check's first look, 2.0 to 4.5 s after the drive returned, found nothing)");
    assert.equal(installerEndWords('upgrade', { closedProc: 1, looks: looks({ start: 3000, end: 5500 }, undefined, 5500), from }), "upgrade: the installer's process was still running when its window closed and ended no later than 4.5 s after the drive returned (the first look took 2.5 s)");
    assert.equal(installerEndWords('upgrade', { closedProc: 1, looks: looks({ start: 3000, end: 5500 }, 9000, 12_500), from }), "upgrade: the installer's process was still running when its window closed and ended between 8.0 and 11.5 s after the drive returned (the first look took 2.5 s)");
    assert.equal(installerEndWords('upgrade', { closedProc: undefined, looks: looks({ start: 3000, end: 5500 }, undefined, 5500), from }), "upgrade: the installer's process ended no later than 4.5 s after the drive returned (the first look took 2.5 s)", 'a script that wrote no fact: no claim');
    assert.match(installerEndWords('upgrade', { closedProc: 0, looks: looks({ start: 3000, end: 5500 }, 3000, 5500), from }), /was gone when its window closed, was seen running again, and ended between/);
  });

  it('is printed in the run: a process that lingered says so, one that was gone does not claim a wait', async () => {
    const lingered = makeWorld({ lingers: () => 6000 });
    assert.equal(await runInstallCheck(lingered.deps), 0, joined(lingered.world));
    assert.match(joined(lingered.world), /new install: the installer's process was still running when its window closed and ended between 5\.0 and 6\.0 s after the drive returned/);
    const gone = makeWorld();
    assert.equal(await runInstallCheck(gone.deps), 0, joined(gone.world));
    assert.ok(!/was still running when its window closed/.test(joined(gone.world)));
  });
});

describe("a process of the installer's pid and name whose path the system would not say", () => {
  const PATHLESS = { pid: 4242, name: 'AIM-1.19.18-win-x64-setup.exe', path: null };

  it('counts as still running, never as ended: it is waited for, and at the bound the problem says it cannot be tied to the installer by path and nothing is ended', async () => {
    const { world, deps } = makeWorld({ lingers: (kind) => (kind === 'new' ? Infinity : undefined), lingerAs: PATHLESS });
    assert.equal(await runInstallCheck(deps), 1);
    const text = joined(world);
    assert.match(text, /PROBLEM at step 'new install: the installer's process': a process \(AIM-1\.19\.18-win-x64-setup.exe pid 4242\) with the installer's name and pid was still running and its program path could not be read, so it cannot be tied to the installer by path and is not ended; 12[01]\.\d s after the drive returned/);
    assert.ok(!text.includes('drive: ended'), 'nothing was ended by the drive');
  });

  it('is waited for until it ends, and says between which looks', async () => {
    const { world, deps } = makeWorld({ lingers: (kind) => (kind === 'new' ? 4000 : undefined), lingerAs: PATHLESS });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /new install: the installer's process was still running when its window closed and ended between 3\.0 and 4\.0 s/);
  });
});

describe('a process list that cannot be read at the bound', () => {
  it('ends nothing and says so, instead of ending a pid last seen long ago or calling it ended', async () => {
    let failFrom;
    const { world, deps } = makeWorld({
      lingers: (kind) => (kind === 'new' ? Infinity : undefined),
      afterInstall: (w, kind) => {
        if (kind === 'new') failFrom = w.clock + 110_000;
      },
    });
    const list = deps.processes.list;
    deps.processes.list = async () => {
      if (failFrom !== undefined && world.clock >= failFrom && world.clock < failFrom + 20_000) throw new Error('the process list is unreadable');
      return list();
    };
    await runInstallCheck(deps);
    const text = joined(world);
    assert.match(text, /PROBLEM at step 'new install: the installer's process': it could not be told whether the installer's process \(pid 4242\) had ended \(the process list: the process list is unreadable\); it may be still running, and nothing is ended; 12\d\.\d s after the drive returned/);
    assert.ok(!text.includes('drive: ended'), 'the drive ended nothing');
  });
});

describe('no AIM installer runs when any installer of the check starts', () => {
  const OTHER = { pid: 321, name: 'AIM-1.18.0-win-x64-setup.exe', path: String.raw`C:\Users\ci-agent\Downloads\AIM-1.18.0-win-x64-setup.exe` };

  it('is looked at before the new install and before the uninstall too, and said each time', async () => {
    const { world, deps } = makeWorld();
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    for (const label of ['new install', 'upgrade', 'uninstall']) assert.match(joined(world), new RegExp(`install check: ${label}: no AIM installer or uninstaller is running`));
  });

  it('waits before the new install for an installer of AIM that runs then, names it, and does not end it', async () => {
    const { world, deps } = makeWorld();
    world.stray = OTHER;
    world.at(7000, () => world.end(OTHER.pid));
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    assert.match(joined(world), /install check: new install: an AIM installer is running before the new install starts \(AIM-1\.18\.0-win-x64-setup.exe pid 321\): waiting up to 120 s for it to end/);
    assert.match(joined(world), /install check: new install: AIM-1\.18\.0-win-x64-setup.exe pid 321 ended \d+\.\d s later/);
    assert.ok(!world.calls.includes('end 321'));
    assert.ok(world.driveStarts[0].at >= 7000, 'the new install started after it ended');
  });

  it('stops the check at the bound before the uninstall, without ending it, and the clean-up still removes the install', async () => {
    const { world, deps } = makeWorld({
      restart: {
        afterInstall: (w) => {
          w.stray = OTHER;
        },
      },
    });
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(lastLine(world), /FAILED at step 'uninstall: no other installer runs': AIM-1\.18\.0-win-x64-setup.exe pid 321 was still running 12\d\.\d s later: the uninstall does not start beside another installer/);
    assert.ok(!world.calls.some((call) => call.startsWith('run Uninstall AIM.exe') && world.calls.indexOf(call) < world.calls.indexOf('close windows')), 'the uninstaller did not start beside it');
    assert.ok(!world.calls.includes('end 321'));
    assert.ok(!world.files.has(lower(PROGRAM)));
  });

  it('is a recorded problem, said clearly, when the process list cannot be read at the first look, and the check goes on', async () => {
    const { world, deps } = makeWorld();
    const list = deps.processes.list;
    let failed = false;
    deps.processes.list = async () => {
      if (!failed && world.log.at(-1)?.startsWith('install check: zip:')) {
        failed = true;
        throw new Error('the process list is unreadable');
      }
      return list();
    };
    assert.equal(await runInstallCheck(deps), 1);
    assert.match(joined(world), /PROBLEM at step 'new install: no other installer runs': it could not be told whether another AIM installer runs before the new install starts \(the process list could not be read: the process list is unreadable\)/);
    assert.match(joined(world), /new install: the components page lists/, 'the check went on to the install');
  });
});

describe('the windows of no known page the drive script saw before its pages', () => {
  const NOTE = `${CAPTURE_NOTE} (no page) was written as it was first seen`;
  const seen = (kind, lines) => (kind === 'new' ? [...lines, ['note', NOTE], ['dump', 'window', 77, '#32770', 'AIM Setup: Verifying installer'], ['dump', 'control', 'Static', 'Verifying installer: 12%', 'checked=', 'enabled=1'], ['note', NOTE], ['dump', 'window', 78, 'Static', ''], ['note', 'the capture of a window of the installer failed (boom in CaptureUnknown)']] : lines);

  it('is ONE line on a drive that went right, with each window\'s class and title, and no dump line', async () => {
    const { world, deps } = makeWorld({ driveText: seen });
    assert.equal(await runInstallCheck(deps), 0, joined(world));
    const text = joined(world);
    assert.match(text, /install check: new install: the drive saw 2 windows of no known page before its pages: #32770 'AIM Setup: Verifying installer'; Static ''/);
    assert.equal([...text.matchAll(/the drive saw \d+ windows? of no known page/g)].length, 1, 'one line');
    assert.ok(!text.includes('drive dump:'), 'no dump line on a green run');
    assert.ok(!text.includes(CAPTURE_NOTE), 'nor the capture notes');
    assert.match(text, /install check: new install: the capture of a window of the installer failed \(boom in CaptureUnknown\)/, 'a failure of the capture itself is always said');
  });

  it('says "1 window" for one, and nothing for none', async () => {
    const one = makeWorld({ driveText: (kind, lines) => (kind === 'new' ? [...lines, ['note', NOTE], ['dump', 'window', 77, '#32770', 'AIM Setup ']] : lines) });
    assert.equal(await runInstallCheck(one.deps), 0);
    assert.match(joined(one.world), /the drive saw 1 window of no known page before its pages: #32770 'AIM Setup'/);
    const none = makeWorld();
    assert.equal(await runInstallCheck(none.deps), 0);
    assert.ok(!joined(none.world).includes('of no known page'));
  });

  it('is printed in full, with its notes, when a later step recorded a problem, and not before', async () => {
    const { world, deps } = makeWorld({ driveText: seen, record: (leftOut) => Buffer.from(recordBytes(leftOut).toString('latin1').replaceAll('\r\n', '\n'), 'latin1') });
    assert.equal(await runInstallCheck(deps), 1);
    const text = joined(world);
    assert.ok(text.includes('install check: new install: the windows of no known page that drive saw before its pages, in full:'));
    assert.ok(text.includes(`install check: new install: ${NOTE}`));
    assert.ok(text.includes('install check: drive dump: window\t77\t#32770\tAIM Setup: Verifying installer'));
    assert.ok(text.includes('install check: drive dump: control\tStatic\tVerifying installer: 12%'));
    assert.ok(text.indexOf('in full:') > text.indexOf('the drive saw 2 windows'), 'after the one line');
    assert.ok(world.calls.includes('dump windows'), 'the problem still dumps the open windows: the capture is not that dump');
  });

  it('is printed at once, in full, on a drive that recorded a problem or stopped (the drive\'s own dump)', async () => {
    const { world, deps } = makeWorld({ driveFails: () => true, driveText: () => [['started', 1], ['note', NOTE], ['problem', 'a soft thing'], ['error', 'boom'], ['dump', 'window', 5, '#32770', 'AIM Setup ']] });
    await runInstallCheck(deps);
    assert.ok(joined(world).includes('install check: drive dump: window\t5\t#32770\tAIM Setup'));
    assert.ok(!joined(world).includes('the drive saw'), 'no summary line for a drive that went wrong');
    assert.ok(!world.calls.includes('dump windows'));
  });

  it('is written by the script with the words the driver keys on, and a run-time error of the capture is a note, said once', () => {
    const script = readFileSync(path.join(import.meta.dirname, 'install-check.ahk'), 'utf8');
    assert.ok(script.includes(`Out("note\`t${CAPTURE_NOTE} (`), 'the capture note starts with the driver\'s words');
    assert.match(script, /try \{\s+CaptureUnknown\(pid\)\s+\} catch Error as errc \{\s+NoteOnce\("the capture of a window of the installer failed", errc\)\s+\}/);
    const once = script.slice(script.indexOf('NoteOnce(what, err) {'), script.indexOf('\n}\n', script.indexOf('NoteOnce(what, err) {')));
    assert.match(once, /if \(NoteSaid\.Has\(what\)\)\s+return\s+NoteSaid\[what\] := true/, 'once for each kind of failure');
    assert.match(once, /Out\("note`t" what/);
    assert.match(script, /\} catch Error as errd \{\s+NoteOnce\("a window could not be written in full", errd\)/, 'a window that cannot be written is told, not swallowed');
  });

  it('forgets what the window showed when no window of the installer is there, so a timeout names what was last true', () => {
    const script = readFileSync(path.join(import.meta.dirname, 'install-check.ahk'), 'utf8');
    assert.match(script, /last := "the " kind " page"\s+\} else \{\s+last := "no window of the installer"\s+\}/);
  });
});
