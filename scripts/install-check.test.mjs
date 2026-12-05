// Tests for scripts/install-check.mjs, the Windows lane's install check (the installer the lane just made, run on the build agent's real desktop and judged): the facts it reads
// (the registry's text, the files, the processes, the drive script's result) and the judging of each one. The registry, the files, the processes and the AutoHotkey run are fakes;
// nothing here needs Windows, AutoHotkey or an installer. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { describe, it } from 'node:test';

import {
  APPROVED_KEY,
  COMPONENTS_HEADING,
  FINISH_HEADING,
  RUN_KEY,
  UNINSTALL_KEY,
  aimUninstallEntries,
  dataFolderRemoval,
  descriptionProblems,
  elevationScript,
  estimatedSizeProblems,
  finishProblems,
  leftoversBefore,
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

const REQUIRED = ['AIM 1.19.18 (with Electron 45.3.4)', 'Node.js 24.22.3', 'ExifTool 13.59.3', 'Microsoft Visual C++ Runtime 2015-2022'];
const OPTIONAL = [
  { id: 'ffmpeg', label: 'ffmpeg' },
  { id: 'rclone', label: 'rclone' },
  { id: 'restic', label: 'restic' },
  { id: 'dnglab', label: 'dnglab' },
  { id: 'hugin', label: 'Hugin' },
];
const EXPECTED = { required: REQUIRED, optional: OPTIONAL };
/** The tree as the drive script reads it: a line per entry with the number of its state image (5 ticked and greyed, 2 ticked, 1 unticked). */
const treeOf = (unticked = []) => [...REQUIRED.map((text) => ({ text, image: 5 })), ...OPTIONAL.map(({ id, label }) => ({ text: label, image: unticked.includes(id) ? 1 : 2 }))].map((line, index) => ({ index, ...line }));

describe('the components page\'s lines', () => {
  it('are the four required ones (ticked and greyed) and the five optional ones, in this order with their words', () => {
    assert.deepEqual(treeProblems(treeOf(), EXPECTED, []), []);
    assert.deepEqual(treeProblems(treeOf(['dnglab']), EXPECTED, ['dnglab']), []);
  });

  it('name a line that is missing, an extra line, a word that differs and an order that differs', () => {
    assert.match(treeProblems(treeOf().slice(0, 8), EXPECTED, []).join('\n'), /9 lines, the page shows 8/);
    assert.match(treeProblems([...treeOf(), { index: 9, text: 'extra', image: 2 }], EXPECTED, []).join('\n'), /9 lines, the page shows 10/);
    const renamed = treeOf().map((line) => (line.text === 'Hugin' ? { ...line, text: 'hugin' } : line));
    assert.match(treeProblems(renamed, EXPECTED, []).join('\n'), /line 9 reads 'hugin', not 'Hugin'/);
    const swapped = treeOf();
    [swapped[4], swapped[5]] = [{ ...swapped[5], index: 4 }, { ...swapped[4], index: 5 }];
    assert.match(treeProblems(swapped, EXPECTED, []).join('\n'), /line 5 reads 'rclone', not 'ffmpeg'/);
  });

  it('name a required line that can be unticked and an optional line in the wrong state, in words and with the image number', () => {
    const open = treeOf().map((line) => (line.index === 1 ? { ...line, image: 2 } : line));
    assert.match(treeProblems(open, EXPECTED, []).join('\n'), /'Node\.js 24\.22\.3' is ticked, not ticked and greyed \(state image 2\)/);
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

  it('is wrong for an empty text, a text of spaces, or a line that was not read (the page has nine)', () => {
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
