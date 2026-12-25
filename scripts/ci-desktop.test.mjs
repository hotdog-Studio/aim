// Tests for scripts/ci-desktop.mjs, the desktop apps' side of a release: the seven names expected for a version (four apps and three update files), the check of an update file against its program, the Windows lane's folder and
// its record, each AppImage lane's record and the controller's collection of both lanes' files, the sums file, the version stamp and the clean-up's decision of what counts as a leftover. The files are made in throwaway folders and
// the process list and the process killer are fakes; nothing here needs Windows or Jenkins. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { once } from 'node:events';

import { appImageFileName, updateFileName } from './appimage-build.mjs';
import { APPIMAGE_ARCHES as BUILD_ARCHES } from './appimage-image.mjs';
import { APPIMAGE_ARCHES } from './appimage-names.mjs';
import { listFiles } from './list-files.mjs';
import {
  APPIMAGE_FOLDER,
  appImageRecordFile,
  artifactNames,
  BASELINE_FILE,
  BUILD_FOLDER,
  crashDialogsOf,
  DESKTOP_FOLDER,
  deliveryProblems,
  endWindowsProcess,
  folderProblems,
  handOverRateLine,
  handOverSizeLine,
  leftoversOf,
  listWindowsProcesses,
  listWindowsWindows,
  newSystemDialogsOf,
  parseRecord,
  RECORD_FILE,
  recordText,
  runCommand,
  STAMP_RECORD_FILE,
  SUMS_FILE,
  sumsProblems,
  sumsText,
  systemDialogsOf,
  SETTLE_MS,
  updateFileProblems,
} from './ci-desktop.mjs';
import { listWithFolders, startedOf } from './ci-holders.mjs';

const VERSION = '1.19.3';
const NAMES = artifactNames(VERSION);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
/** A file name as a regular expression that matches only itself. */
const escaped = (name) => name.replaceAll('.', String.raw`\.`);
const sha512 = (bytes) => createHash('sha512').update(bytes).digest('base64');

/** The size of the embedded block map that the fake AppImages say: the last four bytes of an AppImage are that number, big-endian, as electron-updater reads it. */
const APPIMAGE_BLOCKMAP = 7;
/** What a fake AppImage of an arch holds: some bytes and, last, the four bytes that say the embedded block map's size. */
const imageBytes = (arch, blockMap = APPIMAGE_BLOCKMAP) => `${arch} appimage bytes${String.fromCodePoint(0, 0, blockMap >> 8, blockMap & 0xff)}`;

/** An update file as the packager writes it for a program (`name` holding `bytes`); each field can be told wrong, and `extra` adds lines of other keys. An AppImage's file has the block map's size beside the size, the installer's has neither. */
function updateYaml({ name, bytes, version = VERSION, path: named = name, url = name, hash = sha512(bytes), size = Buffer.byteLength(bytes), noSize = false, blockMapSize = name.endsWith('.AppImage') ? APPIMAGE_BLOCKMAP : undefined, extra = '' }) {
  const entry = [`  - url: ${url}`, `    sha512: ${hash}`, ...(noSize ? [] : [`    size: ${size}`]), ...(blockMapSize === undefined ? [] : [`    blockMapSize: ${blockMapSize}`])];
  const lines = [`version: ${version}`, 'files:', ...entry, `path: ${named}`, `sha512: ${hash}`, "releaseDate: '2026-12-23T10:00:00.000Z'"];
  return `${lines.join('\n')}\n${extra}`;
}

describe('an update file is checked against the program it names', () => {
  const bytes = 'installer bytes';
  const program = { name: NAMES.installer, bytes: Buffer.byteLength(bytes), sha512: sha512(bytes) };
  const check = (text, updateName = NAMES.updateWindows) => updateFileProblems({ version: VERSION, updateName, text, program });
  const good = updateYaml({ name: program.name, bytes });

  it('accepts what the packager writes, and other keys beside the ones it reads', async () => {
    assert.deepEqual(await check(good), []);
    const more = updateYaml({ name: program.name, bytes, extra: `blockMapSize: 1200\nreleaseNotes: 'text'\n` }).replace('    size:', '    blockMapSize: 99\n    size:');
    assert.deepEqual(await check(more), []);
  });

  it('fails a sha512 that is not the program\'s, at the top and in its files entry, naming the file and both hashes', async () => {
    const wrong = sha512('other bytes');
    const top = await check(good.replace(/^sha512: .*$/m, `sha512: ${wrong}`));
    assert.deepEqual(top, [`${NAMES.updateWindows}: sha512 is ${wrong}, ${program.name} has ${program.sha512}`]);
    const entry = await check(updateYaml({ name: program.name, bytes }).replace(/^ {4}sha512: .*$/m, `    sha512: ${wrong}`));
    assert.deepEqual(entry, [`${NAMES.updateWindows}: files[0] sha512 is ${wrong}, ${program.name} has ${program.sha512}`]);
  });

  it('fails a path that names another file, or no file of the release', async () => {
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, path: NAMES.zip })), [`${NAMES.updateWindows}: path is ${NAMES.zip}, not ${program.name}`]);
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, path: 'nothing.exe' })), [`${NAMES.updateWindows}: path is nothing.exe, not ${program.name}`]);
    assert.deepEqual(await check(good.replace(/^path: .*\n/m, '')), [`${NAMES.updateWindows}: path is missing, not ${program.name}`]);
  });

  it('fails a files entry whose url is not the program, and a size that is not its bytes', async () => {
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, url: 'nothing.exe' })), [`${NAMES.updateWindows}: files[0] url is nothing.exe, not ${program.name}`]);
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, size: 99 })), [`${NAMES.updateWindows}: files[0] size is 99, ${program.name} has ${program.bytes} bytes`]);
  });

  it('accepts the installer\'s update file as the packager writes it: no size, because the installer is built without a blockmap', async () => {
    const packagerForm = updateYaml({ name: program.name, bytes, noSize: true });
    assert.ok(!/size/.test(packagerForm) && packagerForm.includes('releaseDate'), 'the fixture is the packager\'s form');
    assert.deepEqual(await check(packagerForm), []);
  });

  it('accepts an AppImage\'s update file as the packager writes it: a size that matches, and the blockmap\'s size beside it', async () => {
    const appImage = { name: NAMES.appImageX64, bytes: Buffer.byteLength(imageBytes('x64')), sha512: sha512(imageBytes('x64')), blockMapSize: APPIMAGE_BLOCKMAP };
    const text = updateYaml({ name: appImage.name, bytes: imageBytes('x64'), blockMapSize: APPIMAGE_BLOCKMAP });
    assert.deepEqual(await updateFileProblems({ version: VERSION, updateName: NAMES.updateX64, text, program: appImage }), []);
  });

  it('still names a size that is there and is not the program\'s bytes: wrong, not a number, null, a string, an object', async () => {
    const wrong = (size) => [`${NAMES.updateWindows}: files[0] size is ${size}, ${program.name} has ${program.bytes} bytes`];
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, size: 99 })), wrong(99));
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, size: 'many' })), wrong('many'));
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, size: 'null' })), wrong('null'), 'null is a size that is there and is no number');
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, size: `"${program.bytes}"` })), wrong(program.bytes), 'a string of the right digits is not the number');
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, size: '\n      bytes: 1' })), wrong('{"bytes":1}'));
  });

  it('holds the same for each of the three update files: the packager\'s settings decide the form, not the file\'s name', async () => {
    for (const updateName of NAMES.updates) {
      assert.deepEqual(await check(updateYaml({ name: program.name, bytes, noSize: true }), updateName), [], `${updateName} without a size`);
      assert.deepEqual(await check(updateYaml({ name: program.name, bytes, size: 99 }), updateName), [`${updateName}: files[0] size is 99, ${program.name} has ${program.bytes} bytes`], `${updateName} with a wrong size`);
    }
  });

  it('still needs the url and the sha512 of the one entry, with no size beside them', async () => {
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, noSize: true, url: 'nothing.exe' })), [`${NAMES.updateWindows}: files[0] url is nothing.exe, not ${program.name}`]);
    const wrong = sha512('other bytes');
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, noSize: true }).replace(/^ {4}sha512: .*$/m, `    sha512: ${wrong}`)), [`${NAMES.updateWindows}: files[0] sha512 is ${wrong}, ${program.name} has ${program.sha512}`]);
  });

  it('prints a field that holds an object or a list as JSON, not as [object Object]', async () => {
    const asObject = await check(good.replace(/^version: .*$/m, 'version:\n  a: 1'));
    assert.deepEqual(asObject, [`${NAMES.updateWindows}: version is {"a":1}, not ${VERSION}`]);
    const asList = await check(good.replace(/^path: .*$/m, 'path: [one, two]'));
    assert.deepEqual(asList, [`${NAMES.updateWindows}: path is ["one","two"], not ${program.name}`]);
    const entry = await check(good.replace(/^ {4}size: .*$/m, '    size:\n      bytes: 1'));
    assert.deepEqual(entry, [`${NAMES.updateWindows}: files[0] size is {"bytes":1}, ${program.name} has ${program.bytes} bytes`]);
  });

  it('fails a version that is not the release\'s', async () => {
    assert.deepEqual(await check(updateYaml({ name: program.name, bytes, version: '1.19.2' })), [`${NAMES.updateWindows}: version is 1.19.2, not ${VERSION}`]);
  });

  it('fails a files list of two entries, or of none, or that is not a list', async () => {
    const second = `  - url: ${NAMES.zip}\n    sha512: ${program.sha512}\n    size: 1\n`;
    const two = good.replace('path:', `${second}path:`);
    assert.deepEqual(await check(two), [`${NAMES.updateWindows}: files has 2 entries, not the one ${program.name}`]);
    assert.deepEqual(await check(`version: ${VERSION}\nfiles: []\npath: ${program.name}\nsha512: ${program.sha512}\n`), [`${NAMES.updateWindows}: files has 0 entries, not the one ${program.name}`]);
    assert.deepEqual(await check(`version: ${VERSION}\nfiles: nope\npath: ${program.name}\nsha512: ${program.sha512}\n`), [`${NAMES.updateWindows}: files is not a list`]);
  });

  it('names every wrong field at once', async () => {
    const problems = await check(updateYaml({ name: program.name, bytes, version: '9.9.9', path: 'x.exe', hash: sha512('no') }));
    assert.equal(problems.length, 4, problems.join('; '));
    assert.ok(problems.every((line) => line.startsWith(`${NAMES.updateWindows}: `)));
  });

  it('fails text that is not YAML of an update file, naming the file', async () => {
    const broken = await check('version: [1.19.3\nfiles: {');
    assert.equal(broken.length, 1);
    assert.match(broken[0], new RegExp(`^${escaped(NAMES.updateWindows)} is not valid YAML \\(`));
    for (const text of ['just words', '', '- a\n- b\n', '42']) {
      assert.deepEqual(await check(text), [`${NAMES.updateWindows} is not an update file: it is not a YAML mapping`], JSON.stringify(text));
    }
  });

  it('names the update file it was given, whichever of the three it is', async () => {
    const other = { name: NAMES.appImageArm64, bytes: 9, sha512: sha512('arm64 bytes') };
    const problems = await updateFileProblems({ version: VERSION, updateName: NAMES.updateArm64, text: good, program: other });
    assert.ok(problems.length > 0 && problems.every((line) => line.startsWith(`${NAMES.updateArm64}: `)), problems.join('; '));
  });
});

describe('the names expected for a version', () => {
  it('are the installer and the zip of build:desktop and the two AppImages, with the stamped version in each', () => {
    assert.equal(NAMES.installer, 'AIM-1.19.3-win-x64-setup.exe');
    assert.equal(NAMES.zip, 'AIM-1.19.3-win-x64.zip');
    assert.equal(NAMES.appImageX64, 'AIM-1.19.3-linux-x86_64.AppImage');
    assert.equal(NAMES.appImageArm64, 'AIM-1.19.3-linux-arm64.AppImage');
    assert.equal(artifactNames('1.20.0').installer, 'AIM-1.20.0-win-x64-setup.exe');
    assert.equal(artifactNames('1.20.0').appImageX64, 'AIM-1.20.0-linux-x86_64.AppImage');
  });

  it('spell the Windows update file once: no script but the names file writes latest.yml as a string, so the build, the install check and the release cannot name two files', () => {
    const root = path.join(import.meta.dirname, '..');
    const spelled = listFiles(root)
      .filter((file) => /^scripts\/[^/]+\.mjs$/.test(file) && !file.endsWith('.test.mjs') && file !== 'scripts/appimage-names.mjs')
      .filter((file) => /(['"])latest\.yml\1/.test(readFileSync(path.join(root, file), 'utf8')));
    assert.deepEqual(spelled, []);
  });

  it('include the three update files: latest.yml for Windows, and the AppImage build\'s own names for the two Linux lanes', () => {
    assert.equal(NAMES.updateWindows, 'latest.yml');
    assert.equal(NAMES.updateX64, 'latest-linux.yml');
    assert.equal(NAMES.updateArm64, 'latest-linux-arm64.yml');
    assert.equal(NAMES.updateX64, updateFileName('x64'), 'one definition of the Linux names');
    assert.equal(NAMES.updateArm64, updateFileName('arm64'));
  });

  it('come in sets: what each lane delivers, what people download, the update files, and all seven in that order', () => {
    assert.deepEqual(NAMES.windows, [NAMES.installer, NAMES.zip, NAMES.updateWindows]);
    assert.deepEqual(NAMES.linuxX64, [NAMES.appImageX64, NAMES.updateX64]);
    assert.deepEqual(NAMES.linuxArm64, [NAMES.appImageArm64, NAMES.updateArm64]);
    assert.deepEqual(NAMES.apps, [NAMES.installer, NAMES.zip, NAMES.appImageX64, NAMES.appImageArm64]);
    assert.deepEqual(NAMES.updates, [NAMES.updateWindows, NAMES.updateX64, NAMES.updateArm64]);
    assert.deepEqual(NAMES.appImages, [NAMES.appImageX64, NAMES.appImageArm64]);
    assert.deepEqual(NAMES.all, [...NAMES.apps, ...NAMES.updates]);
    assert.equal(new Set(NAMES.all).size, 7);
  });

  it('say which program each update file belongs to', () => {
    assert.deepEqual(NAMES.programOf, { [NAMES.updateWindows]: NAMES.installer, [NAMES.updateX64]: NAMES.appImageX64, [NAMES.updateArm64]: NAMES.appImageArm64 });
  });

  it('are the names the AppImage build gives its two files: one definition', () => {
    assert.equal(NAMES.appImageX64, appImageFileName(VERSION, 'x64'));
    assert.equal(NAMES.appImageArm64, appImageFileName(VERSION, 'arm64'));
  });

  it('are made for the architectures the build is made for, and nowhere else', () => {
    assert.deepEqual(APPIMAGE_ARCHES, BUILD_ARCHES);
  });

  it('name each AppImage lane\'s record by its architecture, so the two never meet in one folder', () => {
    assert.equal(APPIMAGE_FOLDER, 'aim-appimage');
    assert.equal(appImageRecordFile('x64'), 'aim-appimage-x64-record.json');
    assert.equal(appImageRecordFile('arm64'), 'aim-appimage-arm64-record.json');
    assert.throws(() => appImageRecordFile('ia32'), /ia32/);
  });

  it('refuse a version that is not MAJOR.MINOR.PATCH', () => {
    for (const bad of ['', '1.19', 'v1.19.3', '1.19.3-rc1', '1.19.3\n', undefined]) {
      assert.throws(() => artifactNames(bad), /is not MAJOR\.MINOR\.PATCH/, String(bad));
    }
  });
});

describe('the lane\'s folder holds exactly the three files, and none is empty', () => {
  const two = [
    { name: NAMES.installer, bytes: 100 },
    { name: NAMES.zip, bytes: 200 },
    { name: NAMES.updateWindows, bytes: 300 },
  ];

  const problems = (files) => folderProblems({ version: VERSION, files, names: NAMES.windows });

  it('accepts the three files in any order', () => {
    assert.deepEqual(problems(two), []);
    assert.deepEqual(problems([...two].reverse()), []);
  });

  it('names a file that is missing', () => {
    assert.deepEqual(problems([two[0], two[2]]), [`${NAMES.zip} is missing`]);
    assert.deepEqual(problems(two.slice(0, 2)), [`${NAMES.updateWindows} is missing`]);
    assert.equal(problems([]).length, 3);
  });

  it('names a file that is empty, or whose size is not a number', () => {
    assert.deepEqual(problems([{ name: NAMES.installer, bytes: 0 }, two[1], two[2]]), [`${NAMES.installer} is empty`]);
    assert.deepEqual(problems([two[0], two[1], { name: NAMES.updateWindows, bytes: 0 }]), [`${NAMES.updateWindows} is empty`]);
    assert.equal(problems([{ name: NAMES.installer, bytes: Number.NaN }, two[1], two[2]]).length, 1);
    assert.equal(problems([{ name: NAMES.installer }, two[1], two[2]]).length, 1);
    assert.equal(problems([{ name: NAMES.installer, bytes: -5 }, two[1], two[2]]).length, 1);
  });

  it('names a file that is not one of the three, and a file of another version', () => {
    const other = artifactNames('1.19.2');
    assert.deepEqual(problems([...two, { name: 'builder-debug.yml', bytes: 3 }]), ['builder-debug.yml is not one of the three files of this release']);
    const old = problems([{ name: other.installer, bytes: 1 }, { name: other.zip, bytes: 1 }, two[2]]);
    assert.equal(old.length, 4, 'the installer and the zip of this version are missing, the two of the other version are not wanted');
  });

  it('refuses an AppImage or its update file in the Windows lane\'s folder: that lane delivers its own three files', () => {
    assert.deepEqual(problems([...two, { name: NAMES.appImageX64, bytes: 5 }]), [`${NAMES.appImageX64} is not one of the three files of this release`]);
    assert.deepEqual(problems([...two, { name: NAMES.updateX64, bytes: 5 }]), [`${NAMES.updateX64} is not one of the three files of this release`]);
  });
});

describe('the release folder holds exactly the seven files, and none is empty', () => {
  const seven = NAMES.all.map((name, index) => ({ name, bytes: 100 * (index + 1) }));
  const without = (name) => seven.filter((file) => file.name !== name);
  const emptied = (name) => seven.map((file) => (file.name === name ? { ...file, bytes: 0 } : file));

  it('is the default: the seven files in any order are right', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: seven }), []);
    assert.deepEqual(folderProblems({ version: VERSION, files: [...seven].reverse() }), []);
  });

  it('names an AppImage that is missing, and says nothing of the files that are there', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: without(NAMES.appImageArm64) }), [`${NAMES.appImageArm64} is missing`]);
    assert.deepEqual(folderProblems({ version: VERSION, files: without(NAMES.appImageX64) }), [`${NAMES.appImageX64} is missing`]);
    assert.equal(folderProblems({ version: VERSION, files: NAMES.windows.map((name) => ({ name, bytes: 1 })) }).length, 4, 'the Windows lane\'s three files alone lack both AppImages and their update files');
    assert.equal(folderProblems({ version: VERSION, files: [] }).length, 7);
  });

  it('names an update file that is missing or empty', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: without(NAMES.updateArm64) }), [`${NAMES.updateArm64} is missing`]);
    assert.deepEqual(folderProblems({ version: VERSION, files: emptied(NAMES.updateX64) }), [`${NAMES.updateX64} is empty`]);
  });

  it('names an AppImage that is empty', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: emptied(NAMES.appImageArm64) }), [`${NAMES.appImageArm64} is empty`]);
  });

  it('names an eighth file, the packager\'s debug file among them', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: [...seven, { name: 'builder-debug.yml', bytes: 3 }] }), ['builder-debug.yml is not one of the seven files of this release']);
  });

  it('names an AppImage of another version as one that is missing and one that is not wanted', () => {
    const other = artifactNames('1.19.2');
    const swapped = [...without(NAMES.appImageArm64), { name: other.appImageArm64, bytes: 4 }];
    assert.deepEqual(folderProblems({ version: VERSION, files: swapped }), [`${NAMES.appImageArm64} is missing`, `${other.appImageArm64} is not one of the seven files of this release`]);
  });
});

describe('the sums file', () => {
  const HASH_C = 'c'.repeat(64);
  const HASH_D = 'd'.repeat(64);
  const HASH_E = 'e'.repeat(64);
  const HASH_F = 'f'.repeat(64);
  const HASH_G = '1'.repeat(64);
  const entries = [
    { name: NAMES.zip, sha256: HASH_B },
    { name: NAMES.appImageArm64, sha256: HASH_D },
    { name: NAMES.installer, sha256: HASH_A },
    { name: NAMES.appImageX64, sha256: HASH_C },
    { name: NAMES.updateWindows, sha256: HASH_E },
    { name: NAMES.updateX64, sha256: HASH_F },
    { name: NAMES.updateArm64, sha256: HASH_G },
  ];
  const good = sumsText(entries);

  it('is `<sha256>  <name>` (two spaces), sorted by name, LF, ending in one LF, with a line for each of the seven files', () => {
    assert.equal(
      good,
      `${HASH_D}  ${NAMES.appImageArm64}\n${HASH_C}  ${NAMES.appImageX64}\n${HASH_A}  ${NAMES.installer}\n${HASH_B}  ${NAMES.zip}\n${HASH_G}  ${NAMES.updateArm64}\n${HASH_F}  ${NAMES.updateX64}\n${HASH_E}  ${NAMES.updateWindows}\n`,
    );
    assert.ok(!good.includes('\r'));
    assert.equal(sumsText([...entries].reverse()), good, 'the order of the input does not matter');
  });

  it('names every artifact once, and nothing else', () => {
    assert.deepEqual(sumsProblems(good, NAMES.all), []);
    const withoutArm = good.split('\n').filter((line) => !line.endsWith(NAMES.appImageArm64)).join('\n');
    assert.deepEqual(sumsProblems(withoutArm, NAMES.all), [`the sums file does not name ${NAMES.appImageArm64}`]);
    assert.equal(sumsProblems(`${HASH_A}  ${NAMES.installer}\n`, NAMES.all).length, 6);
    assert.match(sumsProblems(`${HASH_A}  ${NAMES.installer}\n`, NAMES.all).join('\n'), /does not name AIM-.*\.zip/);
    assert.match(sumsProblems(`${good}${HASH_A}  extra.bin\n`, NAMES.all).join('\n'), /extra\.bin/);
  });

  it('is refused when it is CRLF, unsorted, repeats a name, has a short hash or a single space, each judged on a text that is otherwise right', () => {
    const lines = good.split('\n').filter(Boolean);
    assert.notDeepEqual(sumsProblems(good.replaceAll('\n', '\r\n'), NAMES.all), []);
    assert.notDeepEqual(sumsProblems(`${[...lines].reverse().join('\n')}\n`, NAMES.all), [], 'unsorted');
    assert.notDeepEqual(sumsProblems(`${good}${HASH_A}  ${NAMES.installer}\n`, NAMES.all), [], 'a name twice');
    assert.notDeepEqual(sumsProblems(good.replace(HASH_A, 'abc'), NAMES.all), [], 'a short hash');
    assert.notDeepEqual(sumsProblems(good.replace(`${HASH_A}  `, `${HASH_A} `), NAMES.all), [], 'a single space');
    assert.notDeepEqual(sumsProblems(good.trimEnd(), NAMES.all), [], 'no final LF');
  });

  it('handles a name with a space in it (the form is `<sha256>  <name>`, the name is the rest of the line)', () => {
    const spaced = [{ name: 'AIM x.exe', sha256: HASH_A }, { name: NAMES.zip, sha256: HASH_B }];
    const text = sumsText(spaced);
    assert.ok(text.includes(`${HASH_A}  AIM x.exe
`));
    assert.deepEqual(sumsProblems(text, ['AIM x.exe', NAMES.zip]), []);
    assert.notDeepEqual(sumsProblems(text, ['AIM', NAMES.zip]), [], 'the whole name counts, not its first word');
  });

  it('will not write a hash that is not 64 lower-case hex characters', () => {
    assert.throws(() => sumsText([{ name: NAMES.zip, sha256: 'ABC' }]), /not a SHA-256/);
    assert.throws(() => sumsText([{ name: NAMES.zip, sha256: HASH_A.toUpperCase() }]), /not a SHA-256/);
  });
});

describe('the record the lane writes and the gate reads', () => {
  const files = [
    { name: NAMES.installer, bytes: 10, sha256: HASH_A },
    { name: NAMES.zip, bytes: 20, sha256: HASH_B },
  ];
  const windowsFiles = [...files, { name: NAMES.updateWindows, bytes: 30, sha256: HASH_A }];

  it('round-trips, with the files in name order', () => {
    const text = recordText({ version: VERSION, files: [...files].reverse() });
    assert.ok(text.endsWith('\n'));
    assert.deepEqual(parseRecord(text), { version: VERSION, files });
  });

  it('is refused when it is not JSON, has another shape or a bad hash', () => {
    assert.throws(() => parseRecord('{'), /not valid JSON/);
    assert.throws(() => parseRecord('[]'), /version/);
    assert.throws(() => parseRecord(JSON.stringify({ version: VERSION, files: 'x' })), /files/);
    assert.throws(() => parseRecord(JSON.stringify({ version: VERSION, files: [{ name: 'a', bytes: 1, sha256: 'z' }] })), /sha256/);
    assert.throws(() => parseRecord(JSON.stringify({ version: VERSION, files: [{ name: 'a', bytes: 0.5, sha256: HASH_A }] })), /bytes/);
  });

  it('agrees with the files found: version, names, sizes and hashes', () => {
    const record = { version: VERSION, files };
    const names = [NAMES.installer, NAMES.zip];
    assert.deepEqual(deliveryProblems({ version: VERSION, found: files, record, names }), []);
    assert.match(deliveryProblems({ version: '1.19.4', found: files, record, names }).join('\n'), /record is for 1\.19\.3, not 1\.19\.4/);
    const flipped = [files[0], { ...files[1], sha256: HASH_A }];
    assert.match(deliveryProblems({ version: VERSION, found: flipped, record, names }).join('\n'), new RegExp(`${escaped(NAMES.zip)}: the record says sha256 b`));
    const shorter = [files[0], { ...files[1], bytes: 19 }];
    assert.match(deliveryProblems({ version: VERSION, found: shorter, record, names }).join('\n'), /record says 20 bytes, the file has 19/);
    assert.match(deliveryProblems({ version: VERSION, found: [files[0]], record, names }).join('\n'), /zip is missing/);
  });

  it('judges the seven files of a release by default: a record of the Windows lane\'s three alone does not cover them', () => {
    const record = { version: VERSION, files: windowsFiles };
    const found = [
      ...windowsFiles,
      { name: NAMES.appImageX64, bytes: 3, sha256: HASH_A },
      { name: NAMES.appImageArm64, bytes: 4, sha256: HASH_B },
      { name: NAMES.updateX64, bytes: 5, sha256: HASH_A },
      { name: NAMES.updateArm64, bytes: 6, sha256: HASH_B },
    ];
    assert.deepEqual(deliveryProblems({ version: VERSION, found, record }), [NAMES.appImageX64, NAMES.appImageArm64, NAMES.updateX64, NAMES.updateArm64].map((name) => `${name} is not in the record`));
    const all = { version: VERSION, files: found };
    assert.deepEqual(deliveryProblems({ version: VERSION, found, record: all }), []);
  });
});

describe('the leftovers of a build on the shared desktop', () => {
  const WORKSPACE = String.raw`C:\jenkins\workspace\aim_s19-desktop`;
  const app = String.raw`C:\jenkins\workspace\aim_s19-desktop\dist\desktop\win-unpacked\AIM.exe`;
  const innerNode = String.raw`C:\jenkins\workspace\aim_s19-desktop\dist\desktop\win-unpacked\resources\node\node.exe`;
  const processes = [
    { pid: 4, ppid: 0, name: 'System', path: null },
    { pid: 100, ppid: 4, name: 'node.exe', path: String.raw`C:\Program Files\nodejs\node.exe` },
    { pid: 200, ppid: 100, name: 'AIM.exe', path: app },
    { pid: 201, ppid: 200, name: 'AIM.exe', path: app },
    { pid: 202, ppid: 200, name: 'node.exe', path: innerNode },
    { pid: 300, ppid: 4, name: 'explorer.exe', path: String.raw`C:\Windows\explorer.exe` },
    { pid: 400, ppid: 4, name: 'AIM.exe', path: String.raw`C:\jenkins\workspace\aim_s19-desktop2\dist\AIM.exe` },
  ];
  const left = (list, extra = {}) => leftoversOf(list, { workspace: WORKSPACE, ownPid: 999, ...extra });

  it('are the processes whose program is inside this workspace, by name and pid', () => {
    // deepest first: the two it started come before AIM.exe itself, so ending them in order leaves no orphan
    assert.deepEqual(left(processes).map(({ pid, name }) => [pid, name]), [[201, 'AIM.exe'], [202, 'node.exe'], [200, 'AIM.exe']]);
    assert.ok(left(processes).every((l) => l.path.startsWith(WORKSPACE) && l.why.length > 0));
  });

  it('are not the system\'s Node, the explorer, a process whose program cannot be read, or a folder that only starts with the same name', () => {
    assert.deepEqual(left(processes.filter((p) => p.pid < 200 || p.pid > 202)), []);
  });

  it('compares the way Windows does: case does not matter, a slash is a backslash, a trailing separator is optional', () => {
    const shouting = [{ pid: 7, ppid: 4, name: 'AIM.exe', path: app.toUpperCase() }];
    assert.equal(left(shouting).length, 1);
    for (const workspace of [WORKSPACE.toLowerCase(), `${WORKSPACE}\\`, WORKSPACE.replaceAll('\\', '/')]) {
      assert.equal(leftoversOf(shouting, { workspace, ownPid: 999 }).length, 1, workspace);
    }
  });

  it('never include the process running the clean-up or any ancestor of it, even when it runs from the workspace', () => {
    const mine = [
      { pid: 10, ppid: 4, name: 'cmd.exe', path: String.raw`C:\jenkins\workspace\aim_s19-desktop\tool\cmd.exe` },
      { pid: 11, ppid: 10, name: 'node.exe', path: String.raw`C:\jenkins\workspace\aim_s19-desktop\node\node.exe` },
      { pid: 12, ppid: 4, name: 'AIM.exe', path: app },
    ];
    assert.deepEqual(left(mine, { ownPid: 11 }).map((l) => l.pid), [12]);
  });

  it('survive a process list whose parents form a loop (a reused pid)', () => {
    const loop = [
      { pid: 1, ppid: 2, name: 'a.exe', path: String.raw`C:\x\a.exe` },
      { pid: 2, ppid: 1, name: 'b.exe', path: String.raw`C:\x\b.exe` },
    ];
    assert.deepEqual(left(loop, { ownPid: 1 }), []);
  });

  it('include a crash dialog (WerFault.exe) that was not open when the lane began, wherever it runs: a modal dialog left open is the same failure', () => {
    const dialog = [{ pid: 55, ppid: 4, name: 'WerFault.exe', path: String.raw`C:\Windows\System32\WerFault.exe` }];
    const [found] = left(dialog, { baseline: [] });
    assert.equal(found.pid, 55);
    assert.match(found.why, /crash dialog/);
    assert.equal(left([{ ...dialog[0], name: 'werfault.exe' }], { baseline: [] }).length, 1);
  });

  it('do not charge a crash dialog that was already open at the start (the baseline), nor count any when there is no baseline', () => {
    const dialogs = [
      { pid: 55, ppid: 4, name: 'WerFault.exe', path: String.raw`C:\Windows\System32\WerFault.exe` },
      { pid: 56, ppid: 4, name: 'WerFault.exe', path: String.raw`C:\Windows\System32\WerFault.exe` },
    ];
    assert.deepEqual(left(dialogs, { baseline: [55] }).map((l) => l.pid), [56]);
    assert.deepEqual(left(dialogs), [], 'nothing was recorded at the start, so nothing can be told from an old dialog');
    assert.deepEqual(crashDialogsOf([...dialogs, ...processes]), [55, 56]);
  });

  it('include a process run from elsewhere whose command line names the workspace: the packager\'s 7za, from its cache, writing the zip into dist\\desktop', () => {
    const packager = [
      { pid: 60, ppid: 4, name: '7za.exe', path: String.raw`C:\Users\ci-agent\AppData\Local\electron-builder\Cache\winCodeSign\7za.exe`, commandLine: String.raw`"C:\Users\ci-agent\AppData\Local\electron-builder\Cache\winCodeSign\7za.exe" a -tzip "${WORKSPACE}\dist\desktop\AIM-1.19.18-win-x64.zip" ...` },
      { pid: 61, ppid: 4, name: '7za.exe', path: null, commandLine: `7za a -tzip ${WORKSPACE.replaceAll('\\', '/').toUpperCase()}/dist/desktop/x.zip` },
    ];
    const found = left(packager);
    assert.deepEqual(found.map((l) => l.pid), [60, 61], 'by exact pid');
    assert.ok(found.every((l) => l.why === 'its command line names this workspace'));
    assert.match(found[0].commandLine, /AIM-1.19.18.*zip/);
  });

  it('do not take another workspace, or a longer name that starts with this one, for a mention (the @tmp folder of this workspace is one)', () => {
    const names = (commandLine) => left([{ pid: 70, ppid: 4, name: 'x.exe', path: String.raw`C:\tools\x.exe`, commandLine }]).length;
    assert.equal(names(String.raw`x ${WORKSPACE}2\dist\a.zip`), 0, 'a sibling named with a suffix');
    assert.equal(names(String.raw`x ${WORKSPACE}-old\dist\a.zip`), 0);
    assert.equal(names(String.raw`x ${WORKSPACE}_two\dist\a.zip`), 0);
    assert.equal(names(String.raw`java -jar C:\jenkins\agent.jar -workDir C:\jenkins`), 0, 'the folder above it');
    assert.equal(names(String.raw`x ${WORKSPACE}@tmp\durable-1a2b\script.bat`), 1, 'the workspace\'s own @tmp');
    assert.equal(names(`x "${WORKSPACE}"`), 1, 'a quoted path at the end');
    assert.equal(names(`x ${WORKSPACE}`), 1, 'the path at the very end');
    assert.equal(names(null), 0, 'a process whose command line cannot be read');
  });

  it('never include the step that runs the clean-up, nor the controller\'s monitor of that step, though their command lines name the workspace', () => {
    const step = [
      { pid: 10, ppid: 4, name: 'durable_task_monitor.exe', path: String.raw`C:\ci-agent\caches\durable-task\monitor.exe`, commandLine: String.raw`monitor.exe -working-dir=${WORKSPACE}@tmp\durable-9f8e7d` },
      { pid: 11, ppid: 10, name: 'cmd.exe', path: String.raw`C:\Windows\System32\cmd.exe`, commandLine: String.raw`cmd /c ${WORKSPACE}@tmp\durable-9f8e7d\jenkins-main.bat` },
      { pid: 12, ppid: 11, name: 'node.exe', path: String.raw`C:\Program Files\nodejs\node.exe`, commandLine: `node scripts/ci-desktop.mjs clean ${WORKSPACE}` },
      // not an ancestor, but the same step's folder: a helper of the monitor
      { pid: 13, ppid: 10, name: 'conhost.exe', path: String.raw`C:\Windows\System32\conhost.exe`, commandLine: String.raw`conhost ${WORKSPACE}@tmp\durable-9f8e7d\x` },
      // an earlier, cut-off step's monitor: another folder
      { pid: 14, ppid: 4, name: 'durable_task_monitor.exe', path: String.raw`C:\ci-agent\caches\durable-task\monitor.exe`, commandLine: String.raw`monitor.exe -working-dir=${WORKSPACE}@tmp\durable-0a0a0a` },
    ];
    assert.deepEqual(leftoversOf(step, { workspace: WORKSPACE, ownPid: 12 }).map((l) => l.pid), [14]);
  });

  it('find the smoke\'s own leftover: a program in a folder under the workspace whose name has a space and a non-ASCII letter (dist/desktop-smoke)', () => {
    const folder = String.raw`C:\jenkins\workspace\aim_s19-desktop\dist\desktop-smoke\José Müller app`;
    const smoke = [
      { pid: 80, ppid: 4, name: 'AIM.exe', path: `${folder}\\AIM.exe` },
      { pid: 81, ppid: 80, name: 'node.exe', path: `${folder}\\resources\\node\\node.exe` },
    ];
    assert.deepEqual(left(smoke).map((l) => l.pid), [81, 80], 'the child first');
    assert.ok(left(smoke).every((l) => l.path.includes('José Müller app')), 'the name comes through whole');
    const sibling = [{ pid: 82, ppid: 4, name: 'AIM.exe', path: String.raw`C:\jenkins\workspace\aim_s19-desktop2\dist\desktop-smoke\José Müller app\AIM.exe` }];
    assert.deepEqual(left(sibling), [], 'another workspace is not this one');
    // a workspace that itself has a space and a non-ASCII letter
    const odd = String.raw`C:\jenkins\workspace\aïm s19`;
    assert.equal(leftoversOf([{ pid: 9, ppid: 4, name: 'AIM.exe', path: `${odd}\\dist\\AIM.exe` }], { workspace: odd, ownPid: 999 }).length, 1);
    assert.equal(leftoversOf([{ pid: 9, ppid: 4, name: 'AIM.exe', path: `${odd}2\\dist\\AIM.exe` }], { workspace: odd, ownPid: 999 }).length, 0);
  });
});

describe('the process list as PowerShell prints it (through a fake of the command)', () => {
  const printed = (text) => async () => ({ stdout: text });
  const ONE = String.raw`C:\José Müller\a.exe`;
  const ONE_COMMAND = `"${ONE}" /x`;

  it('asks PowerShell for UTF-8 without a byte order mark, and reads one process or many, with or without a BOM', async () => {
    let asked;
    const run = async (file, args) => {
      asked = { file, args };
      const printedList = [{ pid: 1, ppid: 0, name: 'a.exe', path: ONE, commandLine: ONE_COMMAND, started: '134409397142859670' }, { pid: 2, ppid: 1, name: 'b.exe', path: null }];
      return { stdout: `\uFEFF${JSON.stringify(printedList)}` };
    };
    const list = await listWindowsProcesses(run);
    assert.match(asked.args.join(' '), /\[Console\]::OutputEncoding = \[Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.match(asked.file, /powershell\.exe$/i);
    assert.match(asked.args.join(' '), /commandLine = \$_\.CommandLine/, 'the command line is asked for');
    assert.deepEqual(list, [
      { pid: 1, ppid: 0, name: 'a.exe', path: ONE, commandLine: ONE_COMMAND, started: '134409397142859670' },
      { pid: 2, ppid: 1, name: 'b.exe', path: null, commandLine: null, started: null },
    ]);
    assert.match(asked.args.join(' '), /started = \$\(if \(\$_\.CreationDate\) \{ \[string\]\$_\.CreationDate\.ToFileTimeUtc\(\)/, 'the creation time comes as a string: a FILETIME does not survive a JSON number');
    const single = await listWindowsProcesses(printed(JSON.stringify({ pid: 3, ppid: 0, name: 'c.exe', path: ONE })));
    assert.deepEqual(single, [{ pid: 3, ppid: 0, name: 'c.exe', path: ONE, commandLine: null, started: null }]);
  });
});

describe('the real process list and the real end of a process (Windows only)', { skip: process.platform !== 'win32' && 'Windows only: PowerShell\'s process list and taskkill' }, () => {
  /** A copy of this machine's node.exe under a folder whose name has a space and a non-ASCII letter, running for a minute unless it is ended. */
  async function startChild(folder) {
    const home = path.join(folder, 'José Müller app');
    await mkdir(home, { recursive: true });
    const program = path.join(home, 'node.exe');
    await copyFile(process.execPath, program);
    const child = spawn(program, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    await once(child, 'spawn');
    return { child, program };
  }

  /**
   * The real list with `pid`'s parent link cut: a pid that is in no process now. That is what the decision is for: a cut-off step's orphan (its monitor and cmd are gone). The test's own child is otherwise a child of this
   * runner, and when the runner is itself inside a Jenkins step (an ancestor names `@tmp\durable-<id>`) the decision rightly never ends anything of that step's tree, so it would not report the child. What is read
   * (the program, the command line, the current folder) is still the real list's; only who started the process is not.
   */
  const orphaned = (list, pid) => {
    const used = new Set(list.flatMap((p) => [p.pid, p.ppid]));
    let gone = 4;
    while (used.has(gone)) gone += 4;
    return list.map((p) => (p.pid === pid ? { ...p, ppid: gone } : p));
  };

  it('lists a real child started from such a folder, its path whole (no U+FFFD), and the decision finds it by the folder (as an orphan), and guards it as a child of the runner\'s own step when the runner is in one', { timeout: 30_000 }, async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim ci ünï '));
    const { child, program } = await startChild(folder);
    try {
      const list = await listWindowsProcesses();
      const mine = list.find((p) => p.pid === child.pid);
      assert.ok(mine, 'the child is in the list');
      assert.ok(!String(mine.path).includes('\uFFFD'), `the path came back garbled: ${mine.path}`);
      assert.equal(mine.path.toLowerCase(), program.toLowerCase());
      assert.ok(leftoversOf(orphaned(list, child.pid), { workspace: folder, ownPid: process.pid }).some((l) => l.pid === child.pid && l.why === 'its program is inside this workspace'), 'found by its program');
      // The rule the orphan above steps round: with its parent link as it is (a child of this runner), the same child is never reported when the runner is inside a Jenkins step (an ancestor's command line,
      // as Windows gave it, names an `@tmp\durable-<id>` folder: what a `bat` step's cmd does), and is reported when it is in none. So this holds inside and outside a step.
      const byPid = new Map(list.map((p) => [p.pid, p]));
      let inStep = false;
      for (let pid = process.pid, seen = new Set(); byPid.has(pid) && !seen.has(pid); pid = byPid.get(pid).ppid) {
        seen.add(pid);
        if (/@tmp[\\/]durable-[a-z0-9]+/i.test(String(byPid.get(pid).commandLine ?? ''))) inStep = true;
      }
      assert.equal(mine.ppid, process.pid, 'it is a child of this runner');
      const reported = leftoversOf(list, { workspace: folder, ownPid: process.pid }).some((l) => l.pid === child.pid);
      assert.equal(reported, !inStep, inStep ? 'the runner is inside a step: what it started belongs to that step and is never ended' : 'the runner is in no step: its child is a holder of the folder');
    } finally {
      child.kill();
      await once(child, 'exit');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('reads the real command line of a child whose program is elsewhere, and the decision finds it by that (the packager\'s 7za writing into the workspace)', { timeout: 30_000 }, async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim ci ünï '));
    const zip = path.join(folder, 'dist', 'desktop', 'AIM-1.0.0-win-x64.zip');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', zip], { stdio: 'ignore', windowsHide: true });
    await once(child, 'spawn');
    try {
      const list = await listWindowsProcesses();
      const mine = list.find((p) => p.pid === child.pid);
      assert.ok(mine, 'the child is in the list');
      assert.ok(String(mine.commandLine).toLowerCase().includes(zip.toLowerCase()), `the command line came back whole: ${mine.commandLine}`);
      assert.ok(leftoversOf(orphaned(list, child.pid), { workspace: folder, ownPid: process.pid }).some((l) => l.pid === child.pid && l.why === 'its command line names this workspace'), 'found by its command line');
    } finally {
      child.kill();
      await once(child, 'exit');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('reads the real current folder of a child with a relative command line and its program elsewhere (a cut-off step\'s node in apps/desktop), and the decision finds it by that', { timeout: 60_000 }, async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim ci ünï '));
    const inner = path.join(folder, 'apps', 'desktop');
    await mkdir(inner, { recursive: true });
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: inner, stdio: 'ignore', windowsHide: true });
    await once(child, 'spawn');
    try {
      const noted = [];
      const list = await listWithFolders(undefined, (line) => noted.push(line));
      assert.deepEqual(noted, [], 'the current folders could be read');
      const mine = list.find((p) => p.pid === child.pid);
      assert.ok(mine, 'the child is in the list');
      assert.equal(path.win32.normalize(mine.cwd ?? '').replace(/\\$/, '').toLowerCase(), path.win32.normalize(inner).toLowerCase(), 'its current folder came back whole');
      assert.ok(!String(mine.commandLine).toLowerCase().includes(folder.toLowerCase()), 'nothing in its command line names the folder');
      assert.ok(leftoversOf(orphaned(list, child.pid), { workspace: folder, ownPid: process.pid }).some((l) => l.pid === child.pid && l.why === 'its current folder is inside this workspace'), 'found by its current folder');
    } finally {
      child.kill();
      await once(child, 'exit');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('reads the real start time of a process again and gets what the list gave (the pid check before an end), and nothing for a pid that is gone', { timeout: 60_000 }, async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim ci ünï '));
    const { child } = await startChild(folder);
    try {
      const listed = (await listWindowsProcesses()).find((p) => p.pid === child.pid);
      assert.match(String(listed?.started), /^\d{15,}$/, 'the list carries a FILETIME');
      assert.equal(await startedOf(child.pid), listed.started);
      const exited = once(child, 'exit');
      await endWindowsProcess(child.pid);
      await exited;
      assert.equal(await startedOf(child.pid), undefined, 'no such process now');
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('ends a real child of its own, and the next list no longer has it', { timeout: 30_000 }, async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim ci ünï '));
    const { child } = await startChild(folder);
    try {
      const exited = once(child, 'exit');
      await endWindowsProcess(child.pid);
      await exited;
      const list = await listWindowsProcesses();
      assert.ok(!list.some((p) => p.pid === child.pid), 'the child is not in the list');
      assert.deepEqual(leftoversOf(list, { workspace: folder, ownPid: process.pid }), [], 'nothing of the folder is running any more');
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('lists the real windows of this desktop, each with a handle, a process, a class and a title (read only: it opens nothing and answers nothing)', { timeout: 60_000 }, async () => {
    const windows = await listWindowsWindows();
    assert.ok(Array.isArray(windows));
    for (const w of windows) {
      assert.ok(Number.isSafeInteger(w.hwnd) && w.hwnd > 0, 'a window handle');
      assert.ok(Number.isSafeInteger(w.pid) && w.pid > 0, 'a process id');
      assert.equal(typeof w.className, 'string');
      assert.equal(typeof w.title, 'string');
      assert.ok(w.name === null || typeof w.name === 'string');
    }
    assert.ok(Array.isArray(systemDialogsOf(windows)));
  });
});

/** A throwaway checkout: a folder the commands treat as the workspace. */
let root;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-ci-desktop-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = async (argv, env = {}, deps = {}) => {
  const said = [];
  const code = await runCommand(argv, { VERSION, ...env }, { root, log: (line) => said.push(line), ...deps });
  return { code, said, text: said.join('\n') };
};

/** What build:desktop leaves in dist/desktop: the installer, the zip and the installer's update file among the packager's other output. */
async function fakeBuild({ installer = 'installer bytes', zip = 'zip bytes', version = VERSION, update } = {}) {
  const names = artifactNames(version);
  const dir = path.join(root, BUILD_FOLDER);
  await mkdir(path.join(dir, 'win-unpacked'), { recursive: true });
  if (installer !== null) await writeFile(path.join(dir, names.installer), installer);
  if (zip !== null) await writeFile(path.join(dir, names.zip), zip);
  // the update file the packager writes for the installer: right unless the test says otherwise (null: none was made, a string: that text)
  const updateText = update === undefined ? updateYaml({ name: names.installer, bytes: installer ?? '', version }) : update;
  if (updateText !== null) await writeFile(path.join(dir, names.updateWindows), updateText);
  await writeFile(path.join(dir, 'builder-debug.yml'), 'x');
  await writeFile(path.join(dir, `${names.installer}.blockmap`), 'x');
  await writeFile(path.join(dir, 'win-unpacked', 'AIM.exe'), 'x');
}

describe('collect and verify take the installer\'s update file as the packager writes it (no size)', () => {
  const packagerForm = updateYaml({ name: NAMES.installer, bytes: 'installer bytes', noSize: true });

  it('collect passes it and records it, and verify passes what collect recorded', async () => {
    await fakeBuild({ update: packagerForm });
    const collected = await run(['collect']);
    assert.equal(collected.code, 0, collected.text);
    assert.equal(await readFile(path.join(root, DESKTOP_FOLDER, NAMES.updateWindows), 'utf8'), packagerForm);
    const verified = await run(['verify']);
    assert.equal(verified.code, 0, verified.text);
  });

  it('collect still fails a size it finds that is wrong', async () => {
    await fakeBuild({ update: updateYaml({ name: NAMES.installer, bytes: 'installer bytes', size: 99 }) });
    const { code, text } = await run(['collect']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)}: files\\[0\\] size is 99, ${escaped(NAMES.installer)} has 15 bytes`));
  });
});

describe('collect-appimages takes the AppImages\' update files with their size and blockmap size', () => {
  const imageName = (arch) => appImageFileName(VERSION, arch);
  /** The two lanes' files, the update file of `arch` as `change` makes it from the packager's own text, and both records. */
  async function stashedWith(arch, change) {
    await fakeAppImages({ update: (own) => (own === arch ? change(updateYaml({ name: imageName(own), bytes: imageBytes(own) })) : undefined) });
    for (const lane of ['x64', 'arm64']) assert.equal((await recordAppImage(lane)).code, 0);
    return run(['collect-appimages']);
  }
  const without = (key) => (text) => text.replace(new RegExp(`^ {4}${key}: .*\\n`, 'm'), '');

  it('passes files that carry both, and copies the four', async () => {
    await fakeAppImages({ update: (arch) => updateYaml({ name: imageName(arch), bytes: imageBytes(arch) }) });
    for (const arch of ['x64', 'arm64']) assert.equal((await recordAppImage(arch)).code, 0);
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 0, text);
    assert.equal((await readdir(path.join(root, DESKTOP_FOLDER))).length, 4);
  });

  for (const [arch, updateName] of [['x64', NAMES.updateX64], ['arm64', NAMES.updateArm64]]) {
    it(`fails the ${arch} update file that has no blockMapSize, naming the file and the field, and copies nothing`, async () => {
      const { code, text } = await stashedWith(arch, without('blockMapSize'));
      assert.equal(code, 1);
      assert.match(text, new RegExp(`${escaped(updateName)}: files\\[0\\] blockMapSize is missing, the end of ${escaped(imageName(arch))} says ${APPIMAGE_BLOCKMAP}`));
      await assert.rejects(() => readdir(path.join(root, DESKTOP_FOLDER)), 'nothing was copied');
    });

    it(`fails the ${arch} update file that has no size, naming the file and the field`, async () => {
      const { code, text } = await stashedWith(arch, without('size'));
      assert.equal(code, 1);
      assert.match(text, new RegExp(`${escaped(updateName)}: files\\[0\\] size is missing, ${escaped(imageName(arch))} has ${imageBytes(arch).length} bytes`));
    });

    it(`fails the ${arch} update file whose blockMapSize is not the one the AppImage ends with`, async () => {
      const { code, text } = await stashedWith(arch, (yaml) => yaml.replace(`blockMapSize: ${APPIMAGE_BLOCKMAP}`, `blockMapSize: ${APPIMAGE_BLOCKMAP + 1}`));
      assert.equal(code, 1);
      assert.match(text, new RegExp(`${escaped(updateName)}: files\\[0\\] blockMapSize is ${APPIMAGE_BLOCKMAP + 1}, the end of ${escaped(imageName(arch))} says ${APPIMAGE_BLOCKMAP}`));
    });

    it(`fails the ${arch} update file whose blockMapSize is a text, a list or a fraction, never the number the AppImage ends with`, async () => {
      for (const value of ['"7"', '[7]', '7.5', 'seven']) {
        const { code, text } = await stashedWith(arch, (yaml) => yaml.replace(`blockMapSize: ${APPIMAGE_BLOCKMAP}`, `blockMapSize: ${value}`));
        assert.equal(code, 1, value);
        assert.match(text, new RegExp(`${escaped(updateName)}: files\\[0\\] blockMapSize is `), value);
        await rm(path.join(root, APPIMAGE_FOLDER), { recursive: true });
      }
    });
  }

  it('fails an AppImage whose end does not hold a block map size that fits in the file, even when the update file says the same', async () => {
    for (const bad of [0, 22 + 5]) {
      await fakeAppImages({ arches: ['x64'], bytes: (arch) => imageBytes(arch, bad), update: (arch) => updateYaml({ name: imageName(arch), bytes: imageBytes(arch, bad), blockMapSize: bad }) });
      await fakeAppImages({ arches: ['arm64'] });
      for (const arch of ['x64', 'arm64']) assert.equal((await recordAppImage(arch)).code, 0);
      const { code, text } = await run(['collect-appimages']);
      assert.equal(code, 1, String(bad));
      assert.match(text, new RegExp(`the end of ${escaped(imageName('x64'))} does not hold a block map size that fits in the file \\(it says ${bad}, the file has ${imageBytes('x64').length} bytes\\)`), text);
      await rm(path.join(root, APPIMAGE_FOLDER), { recursive: true });
    }
  });

  it('still passes the installer\'s latest.yml without a size, as the packager writes it', async () => {
    await fakeBuild({ update: updateYaml({ name: NAMES.installer, bytes: 'installer bytes', noSize: true }) });
    const { code, text } = await run(['collect']);
    assert.equal(code, 0, text);
  });
});

describe('collect: the three files go to the lane\'s folder with a record', () => {
  const WINDOWS_UPDATE = updateYaml({ name: NAMES.installer, bytes: 'installer bytes' });

  it('copies exactly the installer, the zip and latest.yml, leaves the packager\'s other output behind, and writes the record with the real hashes', async () => {
    await fakeBuild();
    const { code, text } = await run(['collect']);
    assert.equal(code, 0, text);
    assert.deepEqual((await readdir(path.join(root, DESKTOP_FOLDER))).toSorted(), [NAMES.installer, NAMES.zip, NAMES.updateWindows]);
    const record = parseRecord(await readFile(path.join(root, RECORD_FILE), 'utf8'));
    assert.deepEqual(record, {
      version: VERSION,
      files: [
        { name: NAMES.installer, bytes: 15, sha256: sha('installer bytes') },
        { name: NAMES.zip, bytes: 9, sha256: sha('zip bytes') },
        { name: NAMES.updateWindows, bytes: WINDOWS_UPDATE.length, sha256: sha(WINDOWS_UPDATE) },
      ],
    });
    assert.match(text, new RegExp(escaped(NAMES.installer)));
  });

  it('replaces what an earlier run left in the lane\'s folder', async () => {
    await fakeBuild();
    await mkdir(path.join(root, DESKTOP_FOLDER), { recursive: true });
    await writeFile(path.join(root, DESKTOP_FOLDER, 'stale.bin'), 'old');
    assert.equal((await run(['collect'])).code, 0);
    assert.deepEqual((await readdir(path.join(root, DESKTOP_FOLDER))).toSorted(), [NAMES.installer, NAMES.zip, NAMES.updateWindows]);
  });

  it('fails naming the file build:desktop did not make, and what the folder holds instead', async () => {
    await fakeBuild({ zip: null });
    const { code, text } = await run(['collect']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.zip)} was not made by build:desktop`));
    assert.match(text, /dist[\\/]desktop holds: .*builder-debug\.yml/);
  });

  it('fails naming latest.yml when the packager made no update file, with the same line as for any file it did not make', async () => {
    await fakeBuild({ update: null });
    const { code, text } = await run(['collect']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)} was not made by build:desktop`));
    assert.match(text, /dist[\\/]desktop holds: .*builder-debug\.yml/);
    assert.ok(!(await readdir(root)).includes(RECORD_FILE), 'no record is written for a lane that failed');
  });

  it('fails when latest.yml does not describe the installer, naming the update file and what is wrong, and writes no record', async () => {
    await fakeBuild({ update: updateYaml({ name: NAMES.installer, bytes: 'another installer' }) });
    const { code, text } = await run(['collect']);
    assert.equal(code, 1);
    assert.ok(text.includes(`${NAMES.updateWindows}: sha512 is ${sha512('another installer')}, ${NAMES.installer} has ${sha512('installer bytes')}`), text);
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)}: files\\[0\\] size is `));
    assert.ok(!(await readdir(root)).includes(RECORD_FILE));
  });

  it('fails when latest.yml names a file that is not the installer, or is not YAML', async () => {
    await fakeBuild({ update: updateYaml({ name: NAMES.installer, bytes: 'installer bytes', path: 'other.exe' }) });
    const named = await run(['collect']);
    assert.equal(named.code, 1);
    assert.match(named.text, new RegExp(`${escaped(NAMES.updateWindows)}: path is other\\.exe, not ${escaped(NAMES.installer)}`));
    await rm(path.join(root, BUILD_FOLDER), { recursive: true });
    await fakeBuild({ update: 'files: [' });
    const broken = await run(['collect']);
    assert.equal(broken.code, 1);
    assert.match(broken.text, new RegExp(`${escaped(NAMES.updateWindows)} is not valid YAML`));
  });

  it('fails on an empty file and on a build of another version', async () => {
    await fakeBuild({ installer: '' });
    const empty = await run(['collect']);
    assert.equal(empty.code, 1);
    assert.match(empty.text, /AIM-.*-setup\.exe is empty/);
    await rm(path.join(root, BUILD_FOLDER), { recursive: true });
    await fakeBuild({ version: '1.19.2' });
    assert.equal((await run(['collect'])).code, 1, 'the artifacts must carry the version the Version stage decided');
  });
});

describe('the hand-over\'s two lines: what the stage stashes before it, and its time and rate after it', () => {
  it('say the size in MB of 1,048,576 bytes (one decimal) with the exact bytes, then the seconds (one decimal) and the rate (two)', () => {
    assert.equal(handOverSizeLine(712_816_254), 'hand over: stashing 679.8 MB (712816254 bytes) of aim-desktop/ and aim-desktop-record.json');
    assert.equal(handOverRateLine(104_857_600, 136_087), 'hand over: stashed 100.0 MB in 136.1 s (0.73 MB/s)');
    assert.equal(handOverRateLine(712_816_254, 931_200), 'hand over: stashed 679.8 MB in 931.2 s (0.73 MB/s)');
  });

  it('count a stash that took no time as one millisecond, so the rate is a number', () => {
    assert.equal(handOverRateLine(1_048_576, 0), 'hand over: stashed 1.0 MB in 0.0 s (1000.00 MB/s)');
  });

  /** A record of the given sizes, as collect writes it. */
  const recordOf = (...sizes) => recordText({ version: VERSION, files: sizes.map((bytes, i) => ({ name: `f${i}.bin`, bytes, sha256: HASH_A })) });

  it('handover-size prints the size line from the record, needs no VERSION and exits 0', async () => {
    await writeFile(path.join(root, RECORD_FILE), recordOf(300_000_000, 412_816_254));
    const { code, said } = await run(['handover-size'], { VERSION: '' });
    assert.equal(code, 0);
    assert.deepEqual(said, [handOverSizeLine(712_816_254)]);
  });

  it('handover-rate prints the time and rate line from the record and the stash\'s milliseconds', async () => {
    await writeFile(path.join(root, RECORD_FILE), recordOf(104_857_600));
    const { code, said } = await run(['handover-rate', '136087'], { VERSION: '' });
    assert.equal(code, 0);
    assert.deepEqual(said, ['hand over: stashed 100.0 MB in 136.1 s (0.73 MB/s)']);
  });

  it('a record with no files is a size of zero, not an error', async () => {
    await writeFile(path.join(root, RECORD_FILE), recordOf());
    const size = await run(['handover-size']);
    assert.equal(size.code, 0);
    assert.deepEqual(size.said, ['hand over: stashing 0.0 MB (0 bytes) of aim-desktop/ and aim-desktop-record.json']);
    const rate = await run(['handover-rate', '2500']);
    assert.equal(rate.code, 0);
    assert.deepEqual(rate.said, ['hand over: stashed 0.0 MB in 2.5 s (0.00 MB/s)']);
  });

  it('exit 0 and say why when the record is missing or is not a record: the lines are information and never fail the stage', async () => {
    for (const argv of [['handover-size'], ['handover-rate', '1000']]) {
      const missing = await run(argv);
      assert.equal(missing.code, 0, missing.text);
      assert.match(missing.text, /^hand over: .* not measured: .*aim-desktop-record\.json/);
    }
    await writeFile(path.join(root, RECORD_FILE), 'not json');
    for (const argv of [['handover-size'], ['handover-rate', '1000']]) {
      const garbage = await run(argv);
      assert.equal(garbage.code, 0, garbage.text);
      assert.match(garbage.text, /^hand over: .* not measured: the record is not valid JSON/);
    }
  });

  it('handover-rate exits 0 and says why when its argument is missing or is not a whole number of milliseconds', async () => {
    await writeFile(path.join(root, RECORD_FILE), recordOf(1000));
    for (const argv of [['handover-rate'], ['handover-rate', ''], ['handover-rate', 'abc'], ['handover-rate', '-5'], ['handover-rate', '1.5'], ['handover-rate', '1e3']]) {
      const { code, text } = await run(argv);
      assert.equal(code, 0, argv.join(' '));
      assert.match(text, /^hand over: rate not measured: the stash's milliseconds .*is not a whole number/, argv.join(' '));
    }
  });
});

describe('verify: the controller checks what came back from the agent before the tag', () => {
  /** What the stash gives the controller: the lane's folder and its record. */
  async function delivered() {
    await fakeBuild();
    assert.equal((await run(['collect'])).code, 0);
  }

  it('passes for what collect made, and prints each file with its size and hash', async () => {
    await delivered();
    const { code, text } = await run(['verify']);
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(sha('zip bytes')));
  });

  it('fails when a byte changed on the way, naming the file and both hashes', async () => {
    await delivered();
    await writeFile(path.join(root, DESKTOP_FOLDER, NAMES.zip), 'zip bytez');
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, /the record says sha256 /);
  });

  it('fails when a file is missing, when there is no record, and when the record is for another version', async () => {
    await delivered();
    assert.equal((await run(['verify'], { VERSION: '1.19.4' })).code, 1);
    await rm(path.join(root, DESKTOP_FOLDER, NAMES.installer));
    assert.equal((await run(['verify'])).code, 1);
    await rm(path.join(root, RECORD_FILE));
    const none = await run(['verify']);
    assert.equal(none.code, 1);
    assert.match(none.text, new RegExp(escaped(RECORD_FILE)));
  });

  it('fails on a third file in the lane\'s folder', async () => {
    await delivered();
    await writeFile(path.join(root, DESKTOP_FOLDER, 'notes.txt'), 'x');
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, /notes\.txt is not one of the three files/);
  });

  it('judges the Windows lane\'s three files and no more: an AppImage that is there before its stage ran is not one of them', async () => {
    await delivered();
    await writeFile(path.join(root, DESKTOP_FOLDER, NAMES.appImageX64), 'x');
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.appImageX64)} is not one of the three files`));
  });

  it('fails when latest.yml is gone from the folder, naming it', async () => {
    await delivered();
    await rm(path.join(root, DESKTOP_FOLDER, NAMES.updateWindows));
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)} is missing`));
  });

  it('fails when latest.yml changed on the way: the record\'s hash is wrong, and so is what the file says of the installer', async () => {
    await delivered();
    await writeFile(path.join(root, DESKTOP_FOLDER, NAMES.updateWindows), updateYaml({ name: NAMES.installer, bytes: 'another installer' }));
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)}: the record says sha256 `));
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)}: sha512 is `));
  });

  it('checks latest.yml against the installer again, even when the record agrees with both files: the lane\'s check is not taken on trust', async () => {
    await fakeBuild();
    assert.equal((await run(['collect'])).code, 0);
    const wrong = updateYaml({ name: NAMES.installer, bytes: 'installer bytes', path: 'other.exe' });
    await writeFile(path.join(root, DESKTOP_FOLDER, NAMES.updateWindows), wrong);
    const record = parseRecord(await readFile(path.join(root, RECORD_FILE), 'utf8'));
    const files = record.files.map((file) => (file.name === NAMES.updateWindows ? { ...file, bytes: wrong.length, sha256: sha(wrong) } : file));
    await writeFile(path.join(root, RECORD_FILE), recordText({ version: VERSION, files }));
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)}: path is other\\.exe, not ${escaped(NAMES.installer)}`));
  });
});

/** What the two AppImage lanes leave in aim-appimage/ (the AppImage and the packager's update file, as appimage-build.mjs copies them out): one folder for both arches, since both stashes unstash into it. */
async function fakeAppImages({ arches = ['x64', 'arm64'], version = VERSION, bytes = (arch) => imageBytes(arch), update } = {}) {
  const dir = path.join(root, APPIMAGE_FOLDER);
  await mkdir(dir, { recursive: true });
  for (const arch of arches) {
    const name = appImageFileName(version, arch);
    await writeFile(path.join(dir, name), bytes(arch));
    // the update file the packager writes for that AppImage: right unless the test gives another text for the arch (null: none)
    const text = update?.(arch) === undefined ? updateYaml({ name, bytes: bytes(arch), version }) : update(arch);
    if (text !== null) await writeFile(path.join(dir, updateFileName(arch)), text);
  }
}

const recordAppImage = (arch, env = {}) => run(['record-appimage'], { ARCH: arch, ...env });

describe('record-appimage: an AppImage lane records its two files right before its stash', () => {
  const UPDATE_X64 = updateYaml({ name: appImageFileName(VERSION, 'x64'), bytes: imageBytes('x64') });

  it('writes aim-appimage/aim-appimage-<arch>-record.json for that arch\'s AppImage and its update file alone, with their real sizes and hashes', async () => {
    await fakeAppImages({ arches: ['x64'] });
    const { code, text } = await recordAppImage('x64');
    assert.equal(code, 0, text);
    const record = parseRecord(await readFile(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64')), 'utf8'));
    assert.deepEqual(record, {
      version: VERSION,
      files: [
        { name: NAMES.appImageX64, bytes: imageBytes('x64').length, sha256: sha(imageBytes('x64')) },
        { name: NAMES.updateX64, bytes: UPDATE_X64.length, sha256: sha(UPDATE_X64) },
      ],
    });
    assert.match(text, new RegExp(`${escaped(NAMES.appImageX64)}.*sha256 ${sha(imageBytes('x64'))}`));
    assert.match(text, new RegExp(`${escaped(NAMES.updateX64)}.*sha256 ${sha(UPDATE_X64)}`));
  });

  it('fails naming the update file when the build made none, and writes no record', async () => {
    await fakeAppImages({ arches: ['arm64'], update: () => null });
    const { code, text } = await recordAppImage('arm64');
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateArm64)} is missing`));
    assert.match(text, new RegExp(`aim-appimage holds: .*${escaped(NAMES.appImageArm64)}`));
    assert.ok(!(await readdir(path.join(root, APPIMAGE_FOLDER))).includes(appImageRecordFile('arm64')));
  });

  it('fails naming the update file when it is empty', async () => {
    await fakeAppImages({ arches: ['x64'], update: () => '' });
    const { code, text } = await recordAppImage('x64');
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateX64)} is empty`));
  });

  describe('on a machine where the yaml package cannot be loaded (the arm64 lane\'s agent has no install)', () => {
    /**
     * Runs `record-appimage` for `arch` in a child process whose module loader refuses the specifier yaml, in this test's own folder as the workspace, through a small wrapper that calls the script's own `runCommand`.
     * `command` is the one to run. Resolves with the wrapper's answer `{ code, lines }` and what the child wrote to stderr.
     */
    async function withoutYaml(command, arch) {
      const dir = path.join(root, 'no-yaml');
      await mkdir(dir, { recursive: true });
      const hook = path.join(dir, 'hook.mjs');
      const wrapper = path.join(dir, 'wrapper.mjs');
      await writeFile(hook, "import { registerHooks } from 'node:module';\nregisterHooks({\n  resolve(specifier, context, next) {\n    if (specifier === 'yaml') throw new Error('HOOK: yaml was loaded');\n    return next(specifier, context);\n  },\n});\n");
      const script = pathToFileURL(path.join(import.meta.dirname, 'ci-desktop.mjs')).href;
      await writeFile(wrapper, `import { runCommand } from '${script}';\nconst lines = [];\nconst code = await runCommand([process.env.TEST_COMMAND], { VERSION: process.env.TEST_VERSION, ARCH: process.env.TEST_ARCH }, { root: process.env.TEST_ROOT, log: (line) => lines.push(line) });\nprocess.stdout.write(JSON.stringify({ code, lines }));\n`);
      const env = { ...process.env, TEST_COMMAND: command, TEST_VERSION: VERSION, TEST_ARCH: arch, TEST_ROOT: root };
      const done = await promisify(execFile)(process.execPath, ['--import', pathToFileURL(hook).href, wrapper], { env }).catch((error) => error);
      return { ...JSON.parse(done.stdout || '{"code":null,"lines":[]}'), stderr: String(done.stderr ?? '') };
    }

    it('fails an empty update file with its own line and never asks for yaml', async () => {
      await fakeAppImages({ arches: ['x64'], update: () => '' });
      const { code, lines, stderr } = await withoutYaml('record-appimage', 'x64');
      assert.equal(code, 1, stderr);
      assert.ok(lines.some((line) => line === `ci-desktop: record-appimage failed: ${NAMES.updateX64} is empty`), lines.join('\n'));
      assert.ok(!`${lines.join('\n')}${stderr}`.includes('HOOK'), 'the hook\'s error never appears');
    });

    it('records a good AppImage and its update file, and never asks for yaml', async () => {
      await fakeAppImages({ arches: ['arm64'] });
      const { code, lines, stderr } = await withoutYaml('record-appimage', 'arm64');
      assert.equal(code, 0, `${lines.join('\n')}${stderr}`);
      const record = parseRecord(await readFile(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('arm64')), 'utf8'));
      assert.deepEqual(record.files.map((file) => file.name), [NAMES.appImageArm64, NAMES.updateArm64]);
      assert.ok(!`${lines.join('\n')}${stderr}`.includes('HOOK'), 'the hook\'s error never appears');
    });

    it('is a hook that bites: a command that does check content (collect-appimages) reaches for yaml and is stopped by it', async () => {
      await fakeAppImages();
      for (const arch of ['x64', 'arm64']) assert.equal((await recordAppImage(arch)).code, 0);
      const { code, lines } = await withoutYaml('collect-appimages', 'x64');
      assert.equal(code, 1);
      assert.ok(lines.join('\n').includes('HOOK: yaml was loaded'), lines.join('\n'));
    });
  });

  it('names both files when both are missing', async () => {
    await mkdir(path.join(root, APPIMAGE_FOLDER), { recursive: true });
    const { code, text } = await recordAppImage('x64');
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.appImageX64)} is missing`));
    assert.match(text, new RegExp(`${escaped(NAMES.updateX64)} is missing`));
  });

  it('lists and logs the lane\'s files in the lane\'s own order (the AppImage, then its update file), whatever order they were made in', async () => {
    const dir = path.join(root, APPIMAGE_FOLDER);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, NAMES.updateArm64), updateYaml({ name: NAMES.appImageArm64, bytes: imageBytes('arm64') }));
    await writeFile(path.join(dir, NAMES.appImageArm64), imageBytes('arm64'));
    const { code, said } = await recordAppImage('arm64');
    assert.equal(code, 0, said.join('\n'));
    assert.deepEqual(said.map((line) => line.split('  ')[0]), [`recorded ${NAMES.appImageArm64}`, `recorded ${NAMES.updateArm64}`]);
    const record = parseRecord(await readFile(path.join(dir, appImageRecordFile('arm64')), 'utf8'));
    assert.deepEqual(record.files.map((file) => file.name), [NAMES.appImageArm64, NAMES.updateArm64]);
  });

  it('names the arm64 file for arm64, and the two records sit side by side in one folder without touching each other', async () => {
    await fakeAppImages();
    assert.equal((await recordAppImage('x64')).code, 0);
    assert.equal((await recordAppImage('arm64')).code, 0);
    const held = (await readdir(path.join(root, APPIMAGE_FOLDER))).toSorted();
    assert.deepEqual(held, [NAMES.appImageArm64, NAMES.appImageX64, appImageRecordFile('arm64'), appImageRecordFile('x64'), updateFileName('arm64'), updateFileName('x64')].toSorted());
    const arm = parseRecord(await readFile(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('arm64')), 'utf8'));
    assert.deepEqual(arm.files.map((f) => f.name), [NAMES.appImageArm64, NAMES.updateArm64]);
    const x64 = parseRecord(await readFile(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64')), 'utf8'));
    assert.deepEqual(x64.files.map((f) => f.name), [NAMES.appImageX64, NAMES.updateX64]);
  });

  it('is written again when it is already there', async () => {
    await fakeAppImages({ arches: ['x64'] });
    await recordAppImage('x64');
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.appImageX64), 'changed bytes');
    assert.equal((await recordAppImage('x64')).code, 0);
    const record = parseRecord(await readFile(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64')), 'utf8'));
    assert.equal(record.files[0].sha256, sha('changed bytes'));
  });

  it('fails when this arch\'s AppImage is not there, naming the file and what the folder holds, and writes no record', async () => {
    await fakeAppImages({ arches: ['arm64'] });
    const { code, text } = await recordAppImage('x64');
    assert.equal(code, 1, 'the other arch\'s file is not this one');
    assert.match(text, new RegExp(`${escaped(NAMES.appImageX64)} is missing`));
    assert.match(text, new RegExp(`aim-appimage holds: .*${escaped(NAMES.appImageArm64)}`));
    assert.ok(!(await readdir(path.join(root, APPIMAGE_FOLDER))).includes(appImageRecordFile('x64')));
  });

  it('fails when the folder is not there at all', async () => {
    const { code, text } = await recordAppImage('arm64');
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.appImageArm64)} is missing`));
    assert.match(text, /aim-appimage holds: nothing/);
  });

  it('fails on an empty AppImage and on one of another version', async () => {
    await fakeAppImages({ arches: ['x64'], bytes: () => '' });
    const empty = await recordAppImage('x64');
    assert.equal(empty.code, 1);
    assert.match(empty.text, new RegExp(`${escaped(NAMES.appImageX64)} is empty`));
    await rm(path.join(root, APPIMAGE_FOLDER), { recursive: true });
    await fakeAppImages({ arches: ['x64'], version: '1.19.2' });
    const old = await recordAppImage('x64');
    assert.equal(old.code, 1, 'the AppImage must carry the version the Version stage decided');
    assert.match(old.text, new RegExp(`${escaped(NAMES.appImageX64)} is missing`));
  });

  it('needs ARCH, x64 or arm64, and VERSION: exit 2 and no record', async () => {
    await fakeAppImages();
    for (const arch of [undefined, '', 'ia32', 'X64', 'x86_64']) {
      const { code, text } = await recordAppImage(arch);
      assert.equal(code, 2, String(arch));
      assert.match(text, /record-appimage needs ARCH \(x64 or arm64\)/, String(arch));
    }
    const noVersion = await recordAppImage('x64', { VERSION: '' });
    assert.equal(noVersion.code, 2);
    assert.match(noVersion.text, /needs VERSION/);
    assert.ok(!(await readdir(path.join(root, APPIMAGE_FOLDER))).some((name) => name.endsWith('-record.json')));
  });
});

describe('collect-appimages: the controller checks both lanes\' files against their records and gathers them into the release folder', () => {
  /** What the two stashes give the controller: both AppImages and their update files, with the records. */
  async function stashed(options) {
    await fakeAppImages(options);
    for (const arch of options?.arches ?? ['x64', 'arm64']) assert.equal((await recordAppImage(arch)).code, 0);
  }

  it('copies the two AppImages and their two update files, and nothing else of aim-appimage, into aim-desktop beside the Windows files, and prints each with its size and hash', async () => {
    await fakeBuild();
    assert.equal((await run(['collect'])).code, 0);
    await stashed();
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 0, text);
    assert.deepEqual((await readdir(path.join(root, DESKTOP_FOLDER))).toSorted(), NAMES.all.toSorted());
    for (const arch of ['x64', 'arm64']) {
      const name = appImageFileName(VERSION, arch);
      assert.equal(await readFile(path.join(root, DESKTOP_FOLDER, name), 'utf8'), imageBytes(arch));
      const hash = sha(imageBytes(arch));
      assert.match(text, new RegExp(`${escaped(name)}.*sha256 ${hash}`));
    }
    assert.equal(await readFile(path.join(root, DESKTOP_FOLDER, NAMES.zip), 'utf8'), 'zip bytes', 'the Windows files stay as they were');
    assert.equal(await readFile(path.join(root, DESKTOP_FOLDER, NAMES.updateX64), 'utf8'), updateYaml({ name: NAMES.appImageX64, bytes: imageBytes('x64') }));
    assert.match(text, new RegExp(`${escaped(NAMES.updateArm64)}.*sha256 `));
  });

  it('copies exactly four files, and leaves the records and any other file of aim-appimage where they are', async () => {
    await stashed();
    await writeFile(path.join(root, APPIMAGE_FOLDER, 'builder-debug.yml'), 'x');
    assert.equal((await run(['collect-appimages'])).code, 0);
    const held = await readdir(path.join(root, DESKTOP_FOLDER));
    assert.deepEqual(held.toSorted(), [...NAMES.linuxX64, ...NAMES.linuxArm64].toSorted());
    assert.ok(!held.some((name) => name.endsWith('-record.json') || name === 'builder-debug.yml'));
  });

  it('is written again over an earlier copy, and the folder then passes sums and the release\'s own check of its seven files', async () => {
    await fakeBuild();
    await run(['collect']);
    await stashed();
    assert.equal((await run(['collect-appimages'])).code, 0);
    assert.equal((await run(['collect-appimages'])).code, 0);
    const { code, text } = await run(['sums']);
    assert.equal(code, 0, text);
  });

  it('fails naming the lane whose record is not here: the lane did not deliver', async () => {
    await stashed({ arches: ['x64'] });
    await fakeAppImages({ arches: ['arm64'] });
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 1);
    assert.match(text, /the arm64 AppImage lane's record aim-appimage\/aim-appimage-arm64-record\.json is not here: the lane did not deliver/);
    assert.ok(!text.includes('x64 AppImage lane'), 'the lane that delivered is not blamed');
    assert.ok(!(await readdir(path.join(root, DESKTOP_FOLDER)).catch(() => [])).includes(NAMES.appImageX64), 'nothing is copied when one lane failed');
  });

  it('names both lanes when neither delivered', async () => {
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 1);
    assert.match(text, /the x64 AppImage lane's record .* is not here/);
    assert.match(text, /the arm64 AppImage lane's record .* is not here/);
  });

  it('fails when an AppImage has another size than its record says, with both sizes', async () => {
    await stashed();
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.appImageArm64), 'arm64 appimage bytes plus');
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.appImageArm64)}: the record says ${imageBytes('arm64').length} bytes, the file has ${'arm64 appimage bytes plus'.length}`));
  });

  it('fails when an AppImage has the size of its record and other bytes, with both hashes: a wrong sum', async () => {
    await stashed();
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.appImageX64), 'x64 appimage bytez');
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.appImageX64)}: the record says sha256 ${sha(imageBytes('x64'))}, the file has ${sha('x64 appimage bytez')}`));
    assert.ok(!(await readdir(path.join(root, DESKTOP_FOLDER)).catch(() => [])).includes(NAMES.appImageArm64), 'nothing is copied when one file is wrong');
  });

  it('fails when an AppImage is gone but its record is there, and when a record is for another version', async () => {
    await stashed();
    await rm(path.join(root, APPIMAGE_FOLDER, NAMES.appImageX64));
    const gone = await run(['collect-appimages']);
    assert.equal(gone.code, 1);
    assert.match(gone.text, new RegExp(`${escaped(NAMES.appImageX64)} is missing`));
    await stashed();
    await rm(path.join(root, APPIMAGE_FOLDER, NAMES.updateArm64));
    const noUpdate = await run(['collect-appimages']);
    assert.equal(noUpdate.code, 1);
    assert.match(noUpdate.text, new RegExp(`${escaped(NAMES.updateArm64)} is missing`));
    const other = await run(['collect-appimages'], { VERSION: '1.19.4' });
    assert.equal(other.code, 1);
    assert.match(other.text, /the record is for 1\.19\.3, not 1\.19\.4/);
  });

  it('fails when a record lacks the update file, or names more than the AppImage and its update file, or is not a record', async () => {
    await stashed();
    const recordFile = path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64'));
    const appImage = { name: NAMES.appImageX64, bytes: imageBytes('x64').length, sha256: sha(imageBytes('x64')) };
    const update = updateYaml({ name: NAMES.appImageX64, bytes: imageBytes('x64') });
    await writeFile(recordFile, recordText({ version: VERSION, files: [appImage, { name: 'extra.bin', bytes: 1, sha256: HASH_A }] }));
    const lacking = await run(['collect-appimages']);
    assert.equal(lacking.code, 1);
    assert.match(lacking.text, new RegExp(`${escaped(NAMES.updateX64)} is not in the record`));
    await writeFile(recordFile, recordText({ version: VERSION, files: [appImage, { name: NAMES.updateX64, bytes: update.length, sha256: sha(update) }, { name: 'extra.bin', bytes: 1, sha256: HASH_A }] }));
    const three = await run(['collect-appimages']);
    assert.equal(three.code, 1);
    assert.match(three.text, /the x64 AppImage lane's record names 3 files, not the AppImage and its update file/);
    await writeFile(recordFile, 'not json');
    const garbage = await run(['collect-appimages']);
    assert.equal(garbage.code, 1);
    assert.match(garbage.text, /x64 AppImage lane's record .*is not valid JSON/);
  });

  it('fails when an AppImage lane\'s record is the other arch\'s', async () => {
    await stashed();
    const mine = path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64'));
    await writeFile(mine, await readFile(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('arm64')), 'utf8'));
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.appImageX64)} is not in the record`));
    assert.match(text, new RegExp(`${escaped(NAMES.updateX64)} is not in the record`));
  });

  it('fails when an update file says what is wrong of its AppImage, per arch, naming the update file and copying nothing', async () => {
    const wrong = (arch, fields) => updateYaml({ name: appImageFileName(VERSION, arch), bytes: imageBytes(arch), ...fields });
    await stashed();
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.updateX64), wrong('x64', { hash: sha512('other bytes') }));
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.updateArm64), wrong('arm64', { path: 'AIM-1.19.3-linux-x86_64.AppImage' }));
    await rm(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64')));
    await rm(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('arm64')));
    for (const arch of ['x64', 'arm64']) assert.equal((await recordAppImage(arch)).code, 0, 'a lane records what its packager made, whatever the file says');
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 1);
    assert.ok(text.includes(`${NAMES.updateX64}: sha512 is ${sha512('other bytes')}, ${NAMES.appImageX64} has ${sha512(imageBytes('x64'))}`), text);
    assert.match(text, new RegExp(`${escaped(NAMES.updateArm64)}: path is ${escaped(NAMES.appImageX64)}, not ${escaped(NAMES.appImageArm64)}`));
    assert.ok(!(await readdir(path.join(root, DESKTOP_FOLDER)).catch(() => [])).includes(NAMES.appImageArm64), 'nothing is copied when one file is wrong');
  });

  it('fails when an update file is not YAML, or is of another version', async () => {
    await stashed();
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.updateX64), 'files: [');
    await rm(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64')));
    assert.equal((await recordAppImage('x64')).code, 0);
    const broken = await run(['collect-appimages']);
    assert.equal(broken.code, 1);
    assert.match(broken.text, new RegExp(`${escaped(NAMES.updateX64)} is not valid YAML`));
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.updateX64), updateYaml({ name: NAMES.appImageX64, bytes: imageBytes('x64'), version: '1.19.2' }));
    await rm(path.join(root, APPIMAGE_FOLDER, appImageRecordFile('x64')));
    assert.equal((await recordAppImage('x64')).code, 0);
    const old = await run(['collect-appimages']);
    assert.equal(old.code, 1);
    assert.match(old.text, new RegExp(`${escaped(NAMES.updateX64)}: version is 1\\.19\\.2, not 1\\.19\\.3`));
  });

  it('fails when an update file is not the one its record describes: the bytes changed on the way', async () => {
    await stashed();
    await writeFile(path.join(root, APPIMAGE_FOLDER, NAMES.updateArm64), `${updateYaml({ name: NAMES.appImageArm64, bytes: imageBytes('arm64') })}changed: yes\n`);
    const { code, text } = await run(['collect-appimages']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateArm64)}: the record says `));
  });

  it('needs VERSION and no ARCH', async () => {
    const { code, text } = await run(['collect-appimages'], { VERSION: '' });
    assert.equal(code, 2);
    assert.match(text, /needs VERSION/);
    await stashed();
    assert.equal((await run(['collect-appimages'], { ARCH: 'ia32' })).code, 0, 'the arch is the record step\'s, not this one\'s');
  });
});

/** The release folder as the controller holds it just before the archive: the Windows lane's three files from its stash and the two AppImage lanes' four gathered from theirs. */
async function fakeRelease() {
  await fakeBuild();
  assert.equal((await run(['collect'])).code, 0);
  await fakeAppImages();
  for (const arch of ['x64', 'arm64']) assert.equal((await recordAppImage(arch)).code, 0);
  assert.equal((await run(['collect-appimages'])).code, 0);
}

describe('sums: the SHA256SUMS file the release archives beside the seven files', () => {
  it('names every artifact with the hash of the bytes in the folder now, and checks what it wrote', async () => {
    await fakeRelease();
    const { code, text } = await run(['sums']);
    assert.equal(code, 0, text);
    const written = await readFile(path.join(root, DESKTOP_FOLDER, SUMS_FILE), 'utf8');
    const updateOf = (name, bytes) => sha(updateYaml({ name, bytes }));
    assert.equal(
      written,
      [
        `${sha(imageBytes('arm64'))}  ${NAMES.appImageArm64}`,
        `${sha(imageBytes('x64'))}  ${NAMES.appImageX64}`,
        `${sha('installer bytes')}  ${NAMES.installer}`,
        `${sha('zip bytes')}  ${NAMES.zip}`,
        `${updateOf(NAMES.appImageArm64, imageBytes('arm64'))}  ${NAMES.updateArm64}`,
        `${updateOf(NAMES.appImageX64, imageBytes('x64'))}  ${NAMES.updateX64}`,
        `${updateOf(NAMES.installer, 'installer bytes')}  ${NAMES.updateWindows}`,
        '',
      ].join('\n'),
    );
    assert.deepEqual(sumsProblems(written, NAMES.all), []);
  });

  it('is written again, not extended, when the file is already there, and does not list itself', async () => {
    await fakeRelease();
    await run(['sums']);
    assert.equal((await run(['sums'])).code, 0);
    const written = await readFile(path.join(root, DESKTOP_FOLDER, SUMS_FILE), 'utf8');
    assert.equal(written.split('\n').length, 8);
    assert.ok(!written.includes(SUMS_FILE));
  });

  it('fails, and writes nothing, when a file is missing or empty', async () => {
    await fakeRelease();
    await writeFile(path.join(root, DESKTOP_FOLDER, NAMES.zip), '');
    const empty = await run(['sums']);
    assert.equal(empty.code, 1);
    assert.match(empty.text, /zip is empty/);
    await rm(path.join(root, DESKTOP_FOLDER, NAMES.appImageArm64));
    const missing = await run(['sums']);
    assert.equal(missing.code, 1);
    assert.match(missing.text, new RegExp(`${escaped(NAMES.appImageArm64)} is missing`));
    assert.ok(!(await readdir(path.join(root, DESKTOP_FOLDER))).includes(SUMS_FILE));
  });

  it('fails for the Windows lane\'s files alone: a release without both AppImages and their update files has no sums', async () => {
    await fakeBuild();
    await run(['collect']);
    const { code, text } = await run(['sums']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.appImageX64)} is missing; ${escaped(NAMES.appImageArm64)} is missing; ${escaped(NAMES.updateX64)} is missing; ${escaped(NAMES.updateArm64)} is missing`));
    assert.ok(!(await readdir(path.join(root, DESKTOP_FOLDER))).includes(SUMS_FILE));
  });

  it('fails on an eighth file in the release folder', async () => {
    await fakeRelease();
    await writeFile(path.join(root, DESKTOP_FOLDER, 'builder-debug.yml'), 'x');
    const { code, text } = await run(['sums']);
    assert.equal(code, 1);
    assert.match(text, /builder-debug\.yml is not one of the seven files of this release/);
  });

  it('fails when an update file is missing from the release folder', async () => {
    await fakeRelease();
    await rm(path.join(root, DESKTOP_FOLDER, NAMES.updateWindows));
    const { code, text } = await run(['sums']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.updateWindows)} is missing`));
  });
});

describe('stamp: the release\'s version goes into every manifest of the checkout', () => {
  const manifest = (version) => `{\n  "name": "x",\n  "version": "${version}",\n  "private": true\n}\n`;

  async function checkout() {
    for (const dir of ['.', 'packages/core', 'apps/web', 'apps/worker', 'apps/desktop']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), manifest('1.19.0'));
    }
    await mkdir(path.join(root, 'apps', 'notes'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'notes', 'readme.txt'), 'not a package');
  }

  it('changes the version line of the root and of each package of packages/* and apps/*, and nothing else', async () => {
    await checkout();
    const { code, text } = await run(['stamp']);
    assert.equal(code, 0, text);
    for (const dir of ['.', 'packages/core', 'apps/web', 'apps/worker', 'apps/desktop']) {
      assert.equal(await readFile(path.join(root, dir, 'package.json'), 'utf8'), manifest(VERSION), dir);
    }
    assert.match(text, /5 manifest/);
  });

  it('fails on a version that is not MAJOR.MINOR.PATCH, and on a checkout with no root manifest', async () => {
    await checkout();
    assert.equal((await run(['stamp'], { VERSION: '1.19' })).code, 2);
    await rm(path.join(root, 'package.json'));
    assert.equal((await run(['stamp'])).code, 1);
  });
});

describe('unstamp: the manifests go back to what the checkout held before the stamp (the tests run on the tree\'s own version)', () => {
  const DIRS = ['.', 'packages/core', 'apps/web', 'apps/worker', 'apps/desktop'];
  /** Manifests of different shapes: LF, CRLF, a byte order mark, no final newline, tabs. Every one has its own version line. */
  const shapes = {
    '.': '{\n  "name": "x",\n  "version": "1.19.0",\n  "private": true\n}\n',
    'packages/core': '{\r\n  "name": "c",\r\n  "version": "1.19.0"\r\n}\r\n',
    'apps/web': '\uFEFF{\n  "name": "w",\n  "version": "1.19.0"\n}\n',
    'apps/worker': '{\n  "name": "k",\n  "version": "1.19.0"\n}',
    'apps/desktop': '{\n\t"name": "d",\n\t"version": "1.19.0",\n\t"main": "x"\n}\n',
  };
  const manifestOf = (dir) => path.join(root, dir, 'package.json');
  const TOP = ['apps', 'package.json', 'packages', 'pnpm-lock.yaml'];

  async function checkout() {
    for (const dir of DIRS) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(manifestOf(dir), Buffer.from(shapes[dir], 'utf8'));
    }
    await mkdir(path.join(root, 'apps', 'notes'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'notes', 'readme.txt'), 'not a package, "version": "1.19.0"');
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'version: 9\n');
  }
  const snapshot = async () => Object.fromEntries(await Promise.all(DIRS.map(async (dir) => [dir, (await readFile(manifestOf(dir))).toString('base64')])));

  it('puts back every manifest byte for byte (LF, CRLF, a byte order mark, no final newline, tabs), and takes its own record away', async () => {
    await checkout();
    const before = await snapshot();
    assert.equal((await run(['stamp'])).code, 0);
    assert.notDeepEqual(await snapshot(), before, 'the stamp changed them');
    const undone = await run(['unstamp'], { VERSION: '' });
    assert.equal(undone.code, 0, undone.text);
    assert.deepEqual(await snapshot(), before);
    assert.match(undone.text, /put 5 manifest\(s\) back/);
    assert.ok(!(await readdir(root)).includes(STAMP_RECORD_FILE), 'the record is gone');
  });

  it('touches nothing but the manifests the stamp wrote: another file of the checkout, even one with a version line, is the same afterwards', async () => {
    await checkout();
    await run(['stamp']);
    await writeFile(path.join(root, 'apps', 'notes', 'readme.txt'), 'changed since the stamp, "version": "1.19.0"');
    await run(['unstamp']);
    assert.equal(await readFile(path.join(root, 'apps', 'notes', 'readme.txt'), 'utf8'), 'changed since the stamp, "version": "1.19.0"');
    assert.equal(await readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8'), 'version: 9\n');
    assert.deepEqual((await readdir(root)).toSorted(), TOP);
  });

  it('passes and changes nothing on a tree the stamp never ran on', async () => {
    await checkout();
    const before = await snapshot();
    const undone = await run(['unstamp'], { VERSION: '' });
    assert.equal(undone.code, 0, undone.text);
    assert.match(undone.text, /nothing to put back/);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await readdir(root)).toSorted(), TOP);
  });

  it('puts back the original after two stamps (the second never records the stamped text as the original)', async () => {
    await checkout();
    const before = await snapshot();
    await run(['stamp']);
    await run(['stamp'], { VERSION: '1.19.9' });
    assert.equal((await run(['unstamp'])).code, 0);
    assert.deepEqual(await snapshot(), before);
  });

  it('fails, naming the manifest, when one cannot be put back, and still puts the others back; the record stays for a second try', async () => {
    await checkout();
    await run(['stamp']);
    await rm(manifestOf('apps/web'));
    await mkdir(manifestOf('apps/web')); // a folder where the file was: it cannot be written
    const undone = await run(['unstamp']);
    assert.equal(undone.code, 1);
    assert.match(undone.text, /unstamp failed: .*apps[\\/]web[\\/]package\.json/);
    assert.equal(await readFile(manifestOf('.'), 'utf8'), shapes['.'], 'the others were put back');
    assert.ok((await readdir(root)).includes(STAMP_RECORD_FILE));
  });

  it('fails, naming the manifest, when one still differs from the checkout\'s after it was written back (the check reads the file again)', async () => {
    await checkout();
    await run(['stamp']);
    const tamper = async (file) => {
      if (file.endsWith(path.join('apps', 'worker', 'package.json'))) await writeFile(file, 'rewritten by something else');
    };
    const undone = await run(['unstamp'], {}, { afterRestore: tamper });
    assert.equal(undone.code, 1);
    assert.match(undone.text, /unstamp failed: .*apps[\\/]worker[\\/]package\.json still differs from the checkout's/);
  });

  it('fails on a record it cannot read, and on a record that names a file outside the checkout', async () => {
    await checkout();
    await writeFile(path.join(root, STAMP_RECORD_FILE), 'not json');
    assert.equal((await run(['unstamp'])).code, 1);
    await writeFile(path.join(root, STAMP_RECORD_FILE), JSON.stringify({ files: { '../escape/package.json': 'eA==' } }));
    const outside = await run(['unstamp']);
    assert.equal(outside.code, 1);
    assert.match(outside.text, /outside the checkout/);
  });

  it('accepts a record entry only for a manifest (package.json by name) inside the checkout, and a record with at least one entry', async () => {
    await checkout();
    const cases = [
      [{ files: {} }, /holds no manifest/],
      [{}, /holds no list of manifests/],
      [{ files: { 'apps/notes/readme.txt': 'eA==' } }, /apps\/notes\/readme\.txt .* is not a manifest/],
      [{ files: { 'package.json.bak': 'eA==' } }, /is not a manifest/],
      [{ files: { '../escape/package.json': 'eA==' } }, /outside the checkout/],
      [{ files: { 'apps/../../escape/package.json': 'eA==' } }, /outside the checkout/],
      [{ files: { [path.resolve(root, '..', 'package.json')]: 'eA==' } }, /outside the checkout/],
    ];
    for (const [record, expected] of cases) {
      await writeFile(path.join(root, STAMP_RECORD_FILE), JSON.stringify(record));
      const undone = await run(['unstamp']);
      assert.equal(undone.code, 1, JSON.stringify(record));
      assert.match(undone.text, expected, JSON.stringify(record));
    }
    assert.deepEqual(await snapshot(), Object.fromEntries(DIRS.map((dir) => [dir, Buffer.from(shapes[dir], 'utf8').toString('base64')])), 'nothing was written');
  });

  it('does not refuse a manifest in a folder whose name merely begins with two dots', async () => {
    await checkout();
    await mkdir(path.join(root, '..odd'), { recursive: true });
    const manifest = (version) => `{\n  "version": "${version}"\n}\n`;
    await writeFile(path.join(root, '..odd', 'package.json'), manifest('1.19.7'));
    await writeFile(path.join(root, STAMP_RECORD_FILE), JSON.stringify({ files: { '..odd/package.json': Buffer.from(manifest('1.19.0')).toString('base64') } }));
    const undone = await run(['unstamp']);
    assert.equal(undone.code, 0, undone.text);
    assert.equal(await readFile(path.join(root, '..odd', 'package.json'), 'utf8'), manifest('1.19.0'));
  });

  it('refuses to put old bytes over a manifest that was edited since the stamp (anything but its version line), names it, writes nothing and keeps the record', async () => {
    await checkout();
    await run(['stamp']);
    const edited = '{\n  "name": "k",\n  "version": "1.19.7",\n  "scripts": { "new": "x" }\n}';
    await writeFile(manifestOf('apps/worker'), edited);
    const stamped = await readFile(manifestOf('.'), 'utf8');
    const undone = await run(['unstamp']);
    assert.equal(undone.code, 1);
    assert.match(undone.text, /unstamp failed: apps[\\/]worker[\\/]package\.json was changed after the stamp/);
    assert.equal(await readFile(manifestOf('apps/worker'), 'utf8'), edited, 'the newer edit is still there');
    assert.equal(await readFile(manifestOf('.'), 'utf8'), stamped, 'nothing else was written either');
    assert.ok((await readdir(root)).includes(STAMP_RECORD_FILE));
  });

  it('a second stamp that finds a record that does not belong to the present manifests (one edited, or one added since) refuses and says so; one that belongs is kept as it is', async () => {
    await checkout();
    await run(['stamp']);
    const kept = await readFile(path.join(root, STAMP_RECORD_FILE), 'utf8');
    await writeFile(manifestOf('apps/worker'), '{\n  "name": "k",\n  "version": "1.19.7",\n  "extra": true\n}');
    const edited = await run(['stamp'], { VERSION: '1.19.9' });
    assert.equal(edited.code, 1);
    assert.match(edited.text, /stamp failed: aim-stamp-record\.json is left from an earlier stamp and does not belong to these manifests: apps[\\/]worker[\\/]package\.json was changed after it/);
    assert.equal(await readFile(path.join(root, STAMP_RECORD_FILE), 'utf8'), kept);
    assert.match(await readFile(manifestOf('apps/worker'), 'utf8'), /1\.19\.7/, 'nothing was stamped over it');
    await writeFile(manifestOf('apps/worker'), (await readFile(manifestOf('apps/worker'), 'utf8')).replace(',\n  "extra": true', ''));
    await mkdir(path.join(root, 'packages', 'later'), { recursive: true });
    await writeFile(path.join(root, 'packages', 'later', 'package.json'), shapes['.']);
    const added = await run(['stamp'], { VERSION: '1.19.9' });
    assert.equal(added.code, 1);
    assert.match(added.text, /packages[\\/]later[\\/]package\.json is not in it/);
    await rm(path.join(root, 'packages', 'later'), { recursive: true });
    assert.equal((await run(['stamp'], { VERSION: '1.19.9' })).code, 0, 'a record that belongs is fine');
    assert.equal(await readFile(path.join(root, STAMP_RECORD_FILE), 'utf8'), kept, 'and is not rewritten');
  });

  it('keeps the record out of the tree\'s changes: its name is in .gitignore', () => {
    const ignored = readFileSync(path.join(import.meta.dirname, '..', '.gitignore'), 'utf8').split('\n').map((line) => line.trim());
    assert.ok(ignored.includes(STAMP_RECORD_FILE));
  });
});

describe('clean: the lane leaves the desktop as the next build expects it', () => {
  const inside = (name) => ({ pid: 0, ppid: 4, name, path: `C:\\agent\\ws\\${name}` });

  /** A fake machine: a process list that `end` shortens. */
  function machine(list, { stubborn = [] } = {}) {
    const alive = new Map(list.map((p) => [p.pid, p]));
    const ended = [];
    return {
      ended,
      list: async () => [...alive.values()],
      end: async (pid) => {
        ended.push(pid);
        if (!stubborn.includes(pid)) alive.delete(pid);
      },
    };
  }
  const asWindows = { platform: 'win32', sleep: async () => undefined, workspace: String.raw`C:\agent\ws`, ownPid: 999, windows: async () => [TASKBAR] };

  it('exits 0 and says so when nothing of this workspace is running', async () => {
    const fake = machine([{ ...inside('node.exe'), pid: 5, path: String.raw`C:\Program Files\nodejs\node.exe` }]);
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake });
    assert.equal(code, 0, text);
    assert.deepEqual(fake.ended, []);
    assert.match(text, /desktop is clean/);
  });

  it('reports each leftover by name and pid, ends it, and exits 1: it is a failure of the smoke', async () => {
    const fake = machine([{ ...inside('AIM.exe'), pid: 21 }, { ...inside('node.exe'), pid: 22 }, { pid: 23, ppid: 4, name: 'explorer.exe', path: String.raw`C:\Windows\explorer.exe` }]);
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake });
    assert.equal(code, 1);
    assert.match(text, /AIM\.exe pid 21/);
    assert.match(text, /node\.exe pid 22/);
    assert.ok(!/explorer/.test(text));
    assert.deepEqual(fake.ended.toSorted((a, b) => a - b), [21, 22]);
    assert.match(text, /ended/);
  });

  it('ends a process whose command line names the workspace although its program is not in it (the packager\'s 7za writing the zip), by its exact pid, says so, and judges only after', async () => {
    const zip = String.raw`C:\agent\ws\dist\desktop\AIM-1.19.18-win-x64.zip`;
    const fake = machine([
      { pid: 41, ppid: 4, name: '7za.exe', path: String.raw`C:\cache\7za.exe`, commandLine: `"C:\\cache\\7za.exe" a -tzip "${zip}"` },
      { pid: 42, ppid: 4, name: '7za.exe', path: String.raw`C:\cache\7za.exe`, commandLine: String.raw`"C:\cache\7za.exe" a -tzip "C:\other\ws\x.zip"` },
    ]);
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake });
    assert.equal(code, 1, 'a leftover is still a failure of the lane');
    assert.deepEqual(fake.ended, [41], 'only the one that names the workspace, by its pid');
    assert.match(text, /LEFTOVER 7za\.exe pid 41 \(its command line names this workspace\): C:\\cache\\7za\.exe, command line: .*AIM-1.19.18.*zip/);
    assert.match(text, /ended 7za\.exe pid 41/);
    assert.ok(!text.includes('the desktop is clean'), 'not called clean after leftovers');
    assert.ok(text.indexOf('LEFTOVER') < text.indexOf('ended 7za.exe pid 41'));
  });

  it('ends the tree of a leftover deepest first, each by its own pid: the children of a cut-off step before the step', async () => {
    const WS = String.raw`C:\agent\ws`;
    const fake = machine([
      { pid: 50, ppid: 4, name: 'cmd.exe', path: String.raw`C:\Windows\System32\cmd.exe`, commandLine: String.raw`cmd /c ${WS}@tmp\durable-0ld0ld\jenkins-main.bat` },
      { pid: 51, ppid: 50, name: 'node.exe', path: String.raw`C:\Program Files\nodejs\node.exe`, commandLine: 'node scripts/build-desktop.mjs', cwd: 'C:\\agent\\ws\\apps\\desktop\\' },
      { pid: 52, ppid: 51, name: '7za.exe', path: String.raw`C:\cache\7za.exe`, commandLine: String.raw`7za a x.zip` },
    ]);
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake });
    assert.equal(code, 1);
    assert.deepEqual(fake.ended, [52, 51, 50], 'the grandchild, the child, then the step');
    assert.match(text, /LEFTOVER 7za\.exe pid 52 \(it was started by node\.exe pid 51, which holds this workspace\)/);
    assert.match(text, /LEFTOVER node\.exe pid 51 \(its current folder is inside this workspace\)/);
  });

  it('looks twice, SETTLE_MS apart, and charges only what is there both times: a wrapper still on its way out is not a leftover', async () => {
    const wrapper = { pid: 61, ppid: 4, name: 'cmd.exe', path: String.raw`C:\Windows\System32\cmd.exe`, commandLine: String.raw`cmd /c C:\agent\ws@tmp\durable-prev01\jenkins-main.bat` };
    const stays = { ...inside('AIM.exe'), pid: 62 };
    let looks = 0;
    const slept = [];
    const list = async () => {
      looks += 1;
      return looks === 1 ? [wrapper, stays] : [stays];
    };
    const ended = [];
    const { code, text } = await run(['clean'], {}, { ...asWindows, list, end: async (pid) => ended.push(pid), sleep: async (ms) => slept.push(ms), exists: async () => false });
    assert.equal(code, 1);
    assert.deepEqual(slept, [SETTLE_MS]);
    assert.deepEqual(ended, [62], 'only the one that was there both times');
    assert.match(text, /cmd\.exe pid 61 was running 2 s earlier and is gone now: not charged to this lane/);
    assert.ok(!/LEFTOVER cmd\.exe/.test(text));
    let again = 0;
    const nothing = await run(['clean'], {}, { ...asWindows, list: async () => ((again += 1) === 1 ? [wrapper] : []), end: async () => assert.fail('nothing to end'), sleep: async () => undefined, exists: async () => false });
    assert.equal(nothing.code, 0, nothing.text);
    assert.match(nothing.text, /the desktop is clean/);
  });

  it('does not look twice when the first look finds nothing (no wait on a clean desktop)', async () => {
    const slept = [];
    const { code } = await run(['clean'], {}, { ...asWindows, list: async () => [], sleep: async (ms) => slept.push(ms) });
    assert.equal(code, 0);
    assert.deepEqual(slept, []);
  });

  it('does not charge the wrapper of a step whose jenkins-result.txt is written, and does charge one whose result is not', async () => {
    const wrapper = { pid: 71, ppid: 4, name: 'cmd.exe', path: String.raw`C:\Windows\System32\cmd.exe`, commandLine: String.raw`cmd /c C:\agent\ws@tmp\durable-prev01\jenkins-main.bat` };
    const asked = [];
    const done = await run(['clean'], {}, { ...asWindows, list: async () => [wrapper], end: async () => assert.fail('a finished step\'s wrapper is not ended'), exists: async (file) => (asked.push(file), true) });
    assert.equal(done.code, 0, done.text);
    assert.deepEqual(asked, [String.raw`C:\agent\ws@tmp\durable-prev01\jenkins-result.txt`], 'the control folder\'s result file, nothing else');
    const open = await run(['clean'], {}, { ...asWindows, list: async () => [wrapper], end: async () => undefined, exists: async () => false });
    assert.equal(open.code, 1);
    assert.match(open.text, /LEFTOVER cmd\.exe pid 71 \(its command line names this workspace\)/);
    const unreadable = await run(['clean'], {}, { ...asWindows, list: async () => [wrapper], end: async () => undefined, exists: async () => { throw new Error('EPERM'); } });
    assert.equal(unreadable.code, 1, 'a result file that cannot be looked at does not clear it');
  });

  it('does not end a process whose pid was reused since the snapshot: its start time is read again just before, and it is said', async () => {
    const fake = machine([
      { ...inside('AIM.exe'), pid: 81, started: '100' },
      { ...inside('AIM.exe'), pid: 82, started: '200' },
    ]);
    const startedOf = async (pid) => (pid === 81 ? '777' : '200');
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake, startedOf });
    assert.equal(code, 1);
    assert.deepEqual(fake.ended, [82]);
    assert.match(text, /AIM\.exe pid 81 was not ended: its pid belongs to another process now/);
    assert.match(text, /ended AIM\.exe pid 82/);
  });

  it('says in its success line how many processes\' current folders could not be read: nothing more than was seen is claimed', async () => {
    const some = await run(['clean'], {}, { ...asWindows, list: async () => [{ pid: 5, ppid: 4, name: 'a.exe', path: null, cwd: 'C:\\x' }, { pid: 6, ppid: 4, name: 'b.exe', path: null }] });
    assert.equal(some.code, 0, some.text);
    assert.match(some.text, /the desktop is clean: nothing of C:\\agent\\ws is running and no system dialog came up \(the current folder of 1 of 2 processes could not be read\)/);
    const all = await run(['clean'], {}, { ...asWindows, list: async () => [{ pid: 5, ppid: 4, name: 'a.exe', path: null }] });
    assert.match(all.text, /no system dialog came up \(no process's current folder could be read\)/);
    const read = await run(['clean'], {}, { ...asWindows, list: async () => [{ pid: 5, ppid: 4, name: 'a.exe', path: null, cwd: 'C:\\x' }] });
    assert.match(read.text, /no system dialog came up$/m);
  });

  it('says which process could not be ended, still exits 1, and a failing end does not stop the others', async () => {
    const failing = machine([{ ...inside('AIM.exe'), pid: 31 }, { ...inside('AIM.exe'), pid: 32 }], { stubborn: [31] });
    const end = async (pid) => {
      if (pid === 31) throw new Error('Access is denied');
      await failing.end(pid);
    };
    const { code, text } = await run(['clean'], {}, { ...asWindows, list: failing.list, end });
    assert.equal(code, 1);
    assert.match(text, /pid 31 could not be ended/);
    assert.match(text, /pid 32/);
  });

  it('a throw elsewhere in clean is exit 3, "could not tell", not exit 1, which says something was left: the Jenkinsfile words 1 as a leftover and the rest as an unknown', async () => {
    const { code, text } = await run(['clean'], {}, { ...asWindows, list: async () => [null] });
    assert.equal(code, 3, text);
    assert.match(text, /ci-desktop: clean failed: /);
  });

  it('a throw in baseline (here: the folder it writes to is not there) is exit 3 as well, and a throw in the undo of the stamp stays exit 1', async () => {
    const lost = path.join(root, 'no-such-folder');
    const baselined = await run(['baseline'], {}, { ...asWindows, root: lost, list: async () => [] });
    assert.equal(baselined.code, 3, baselined.text);
    assert.match(baselined.text, /ci-desktop: baseline failed: /);
    await writeFile(path.join(root, STAMP_RECORD_FILE), 'this is not a record');
    const undone = await run(['unstamp'], { VERSION: '' });
    assert.equal(undone.code, 1, undone.text);
    assert.match(undone.text, /ci-desktop: unstamp failed: /);
  });

  it('is for the Windows agent: elsewhere it refuses instead of claiming a clean desktop', async () => {
    const { code, text } = await run(['clean'], {}, { ...asWindows, platform: 'linux', ...machine([]) });
    assert.equal(code, 2);
    assert.match(text, /Windows/);
  });

  it('exits 3, not 1, when the process list cannot be read: it is not known whether the desktop is clean, and nothing is called a leftover', async () => {
    const list = async () => {
      throw new Error('powershell.exe is not here');
    };
    const { code, text } = await run(['clean'], {}, { ...asWindows, list, end: async () => undefined });
    assert.equal(code, 3);
    assert.match(text, /could not read the process list \(powershell\.exe is not here\).*not known whether the desktop is clean/);
    assert.ok(!/LEFTOVER/.test(text));
  });

  it('finds the smoke\'s leftover in a folder with a space and a non-ASCII letter under the workspace, and ends it', async () => {
    const fake = machine([{ pid: 41, ppid: 4, name: 'AIM.exe', path: String.raw`C:\agent\ws\dist\desktop-smoke\José Müller app\AIM.exe` }]);
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake });
    assert.equal(code, 1);
    assert.match(text, /LEFTOVER AIM\.exe pid 41 .*José Müller app/);
    assert.deepEqual(fake.ended, [41]);
  });

  it('charges a crash dialog only when it is not in the baseline the lane recorded; with no baseline file it counts none', async () => {
    const dialogs = [{ pid: 51, ppid: 4, name: 'WerFault.exe', path: String.raw`C:\Windows\System32\WerFault.exe` }, { pid: 52, ppid: 4, name: 'WerFault.exe', path: String.raw`C:\Windows\System32\WerFault.exe` }];
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [51] }));
    const fake = machine(dialogs);
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, ...fake });
    assert.equal(code, 1);
    assert.deepEqual(fake.ended, [52]);
    assert.match(text, /crash dialog/);
    await rm(path.join(root, BASELINE_FILE));
    const none = machine(dialogs);
    assert.equal((await run(['clean'], {}, { ...asWindows, workspace: root, ...none })).code, 0);
    assert.deepEqual(none.ended, []);
  });
});

describe('baseline: the crash dialogs already open when the lane begins', () => {
  it('writes the pids of the WerFault.exe processes it finds and says so', async () => {
    const list = async () => [{ pid: 7, ppid: 4, name: 'WerFault.exe', path: null }, { pid: 8, ppid: 4, name: 'node.exe', path: null }];
    const { code, text } = await run(['baseline'], { VERSION: '' }, { platform: 'win32', list, windows: async () => [TASKBAR] });
    assert.equal(code, 0, text);
    assert.deepEqual(JSON.parse(await readFile(path.join(root, BASELINE_FILE), 'utf8')), { crashDialogs: [7], systemDialogs: [] });
    assert.match(text, /1 crash dialog\(s\) already open \(pid 7\)/);
  });

  it('needs no VERSION, refuses off Windows (2) and exits 3 when the list cannot be read, writing nothing then', async () => {
    assert.equal((await run(['baseline'], {}, { platform: 'linux', list: async () => [] })).code, 2);
    const failing = await run(['baseline'], {}, { platform: 'win32', list: async () => { throw new Error('no'); }, windows: async () => [] });
    assert.equal(failing.code, 3);
    assert.deepEqual(await readdir(root), []);
  });
});

const TASKBAR = { hwnd: 7, pid: 1, name: 'explorer.exe', className: 'Shell_TrayWnd', title: '' };

describe('the system dialogs of a shared desktop (the firewall question a listen beyond loopback raises)', () => {
  const win = (extra) => ({ hwnd: 1000, pid: 4242, name: 'explorer.exe', className: 'CabinetWClass', title: 'Downloads', ...extra });
  const firewall = win({ hwnd: 2001, pid: 5150, name: 'PickerHost.exe', className: 'Shell_SystemDialog', title: 'Windows Security' });
  const other = win({ hwnd: 2002, pid: 5151, name: 'PickerHost.exe', className: 'Shell_SystemDialog', title: 'Select a folder' });

  it('are the windows of class Shell_SystemDialog, and the PickerHost.exe window titled Windows Security, whatever the case', () => {
    assert.deepEqual(systemDialogsOf([win(), firewall, other]), [firewall, other]);
    const shouting = win({ className: 'SHELL_SYSTEMDIALOG', name: null, title: '' });
    assert.deepEqual(systemDialogsOf([shouting]), [shouting]);
    const titled = win({ name: 'pickerhost.EXE', className: 'SomethingElse', title: 'Windows Security' });
    assert.deepEqual(systemDialogsOf([titled]), [titled]);
  });

  it('are not an ordinary window, the Windows Security app itself, or a PickerHost window of another title and class', () => {
    const app = win({ name: 'ApplicationFrameHost.exe', className: 'ApplicationFrameWindow', title: 'Windows Security' });
    const picker = win({ name: 'PickerHost.exe', className: 'SomethingElse', title: 'Open' });
    assert.deepEqual(systemDialogsOf([win(), app, picker, win({ title: 'Windows Security' })]), []);
  });

  it('are new only when the baseline did not have that window of that process; with no baseline none can be told from an old one', () => {
    const now = [firewall, other];
    const recorded = { hwnd: 2001, pid: 5150, name: 'PickerHost.exe', className: 'Shell_SystemDialog', title: 'Windows Security' };
    assert.deepEqual(newSystemDialogsOf(now, [recorded]), { fresh: [other], already: [firewall] });
    assert.deepEqual(newSystemDialogsOf(now, []), { fresh: now, already: [] });
    assert.deepEqual(newSystemDialogsOf(now, undefined), { fresh: [], already: [] }, 'nothing was recorded at the start');
    assert.deepEqual(newSystemDialogsOf([{ ...firewall, pid: 6000 }], [recorded]).fresh.length, 1, 'the same window handle of another process is another window');
    assert.deepEqual(newSystemDialogsOf([win()], []), { fresh: [], already: [] });
  });
});

describe('the window list as PowerShell prints it (through a fake of the command)', () => {
  it('asks PowerShell by its own path for UTF-8 and an encoded command, and reads one window or many, with or without a BOM', async () => {
    let asked;
    const run = async (file, args, options) => {
      asked = { file, args, options };
      return { stdout: `\uFEFF${JSON.stringify([{ hwnd: 1, pid: 2, name: 'a.exe', className: 'A', title: 'José' }, { hwnd: 3, pid: 4, name: null, className: 'B', title: '' }])}` };
    };
    const list = await listWindowsWindows(run);
    assert.match(asked.file, /powershell\.exe$/i);
    assert.deepEqual(asked.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(asked.args[3], 'base64').toString('utf16le');
    assert.match(script, /OutputEncoding = \[Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.match(script, /EnumWindows/);
    assert.match(script, /GetClassName/);
    assert.ok(asked.options.timeout > 0 && asked.options.timeout <= 60_000, 'it is bounded');
    assert.deepEqual(list, [
      { hwnd: 1, pid: 2, name: 'a.exe', className: 'A', title: 'José' },
      { hwnd: 3, pid: 4, name: null, className: 'B', title: '' },
    ]);
    const single = await listWindowsWindows(async () => ({ stdout: JSON.stringify({ hwnd: 5, pid: 6, name: 'c.exe', className: 'C', title: 't' }) }));
    assert.deepEqual(single, [{ hwnd: 5, pid: 6, name: 'c.exe', className: 'C', title: 't' }]);
    assert.deepEqual(await listWindowsWindows(async () => ({ stdout: '' })), [], 'a desktop with no window prints nothing');
  });
});

describe('clean: a system dialog the lane leaves on the shared desktop fails it (and is never clicked, closed or ended)', () => {
  const asWindows = { platform: 'win32', sleep: async () => undefined, workspace: String.raw`C:\agent\ws`, ownPid: 999 };
  const firewall = { hwnd: 2001, pid: 5150, name: 'PickerHost.exe', className: 'Shell_SystemDialog', title: 'Windows Security' };
  const ordinary = { hwnd: 1000, pid: 4242, name: 'explorer.exe', className: 'CabinetWClass', title: 'Downloads' };
  const noProcesses = async () => [{ pid: 5150, ppid: 4, name: 'PickerHost.exe', path: String.raw`C:\Windows\System32\PickerHost.exe` }];
  const neverEnd = (ended) => async (pid) => {
    ended.push(pid);
  };

  it('exits 1 for a dialog that was not there at the start, naming it and what raises it, and ends nothing', async () => {
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [] }));
    const ended = [];
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: noProcesses, windows: async () => [ordinary, firewall], end: neverEnd(ended) });
    assert.equal(code, 1, text);
    assert.deepEqual(ended, [], 'the dialog is not ended: an answer to the firewall is the owner\'s');
    assert.match(text, /SYSTEM DIALOG 'Windows Security' \(PickerHost\.exe pid 5150, class Shell_SystemDialog\)/);
    assert.match(text, /firewall/i);
    assert.match(text, /listens? beyond loopback/);
    assert.match(text, /not clicked, closed or ended/);
    assert.match(text, /failure of the lane/);
    assert.ok(!/the desktop is clean/.test(text));
  });

  it('does not charge a dialog that was already open at the start: it says it was already there, and exits 0', async () => {
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [firewall] }));
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [firewall] });
    assert.equal(code, 0, text);
    assert.match(text, /already there/);
    assert.match(text, /Windows Security/);
    assert.match(text, /not charged to this lane/);
  });

  it('charges only the new one when an old one is still there too', async () => {
    const second = { ...firewall, hwnd: 2002, pid: 5151 };
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [firewall] }));
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [firewall, second] });
    assert.equal(code, 1);
    assert.match(text, /pid 5151/);
    assert.match(text, /already there[^\n]*pid 5150/);
  });

  it('with no baseline file (or one that predates this check) counts none, and says it could not tell', async () => {
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [firewall] });
    assert.equal(code, 0, text);
    assert.match(text, /no record of the system dialogs open when the lane began/);
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [] }));
    assert.equal((await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [firewall] })).code, 0);
  });

  it('says the desktop is clean when no system dialog is open, and counts an ordinary window as nothing', async () => {
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [] }));
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [ordinary] });
    assert.equal(code, 0, text);
    assert.match(text, /desktop is clean/);
  });

  it('exits 3 when the window list cannot be read and nothing else is wrong: it is not known whether a dialog is open', async () => {
    const windows = async () => {
      throw new Error('Add-Type failed');
    };
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows });
    assert.equal(code, 3);
    assert.match(text, /could not read the window list \(Add-Type failed\).*not known whether a system dialog is open/);
    assert.ok(!/desktop is clean/.test(text));
  });

  it('still ends a leftover process, and exits 1, when the window list cannot be read', async () => {
    const left = [{ pid: 21, ppid: 4, name: 'AIM.exe', path: String.raw`C:\agent\ws\AIM.exe` }];
    const ended = [];
    const windows = async () => {
      throw new Error('no');
    };
    const { code } = await run(['clean'], {}, { ...asWindows, list: async () => left.filter((p) => !ended.includes(p.pid)), windows, end: neverEnd(ended) });
    assert.equal(code, 1);
    assert.deepEqual(ended, [21]);
  });

  it('reports a leftover process and a new dialog together, ends only the process, and exits 1', async () => {
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [] }));
    const left = [{ pid: 21, ppid: 4, name: 'AIM.exe', path: `${root}\\AIM.exe` }];
    const ended = [];
    const list = async () => left.filter((p) => !ended.includes(p.pid));
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list, windows: async () => [firewall], end: neverEnd(ended) });
    assert.equal(code, 1);
    assert.deepEqual(ended, [21]);
    assert.match(text, /LEFTOVER AIM\.exe pid 21/);
    assert.match(text, /SYSTEM DIALOG/);
  });
});

describe('baseline: the system dialogs already open when the lane begins', () => {
  const firewall = { hwnd: 2001, pid: 5150, name: 'PickerHost.exe', className: 'Shell_SystemDialog', title: 'Windows Security' };

  it('writes the system dialogs it finds (and not the ordinary windows), and says which are not charged to the lane', async () => {
    const windows = async () => [{ hwnd: 1, pid: 2, name: 'explorer.exe', className: 'CabinetWClass', title: 'x' }, firewall];
    const { code, text } = await run(['baseline'], { VERSION: '' }, { platform: 'win32', list: async () => [], windows });
    assert.equal(code, 0, text);
    assert.deepEqual(JSON.parse(await readFile(path.join(root, BASELINE_FILE), 'utf8')), { crashDialogs: [], systemDialogs: [firewall] });
    assert.match(text, /1 system dialog\(s\) already open \(PickerHost\.exe pid 5150: Windows Security\), not charged to this lane/);
  });

  it('exits 3 and writes nothing when the window list cannot be read: the clean-up could not tell an old dialog from a new one', async () => {
    const windows = async () => {
      throw new Error('no windows');
    };
    const { code, text } = await run(['baseline'], {}, { platform: 'win32', list: async () => [], windows });
    assert.equal(code, 3);
    assert.match(text, /could not read the window list \(no windows\)/);
    assert.deepEqual(await readdir(root), []);
  });
});

describe('a window list that is empty or hostile (the check must never be blind or be written to by a title)', () => {
  const asWindows = { platform: 'win32', sleep: async () => undefined, workspace: String.raw`C:\agent\ws`, ownPid: 999 };
  const firewall = { hwnd: 2001, pid: 5150, name: 'PickerHost.exe', className: 'Shell_SystemDialog', title: 'Windows Security' };

  it('clean exits 3 for an EMPTY window list (a session with no desktop sees nothing: the check would never fire), and says how many windows it read', async () => {
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [] });
    assert.equal(code, 3, text);
    assert.match(text, /could not read the window list \(no top-level window was found[^)]*\).*not known whether a system dialog is open/);
    assert.ok(!/desktop is clean/.test(text));
  });

  it('baseline exits 3 for an EMPTY window list and writes nothing', async () => {
    const { code, text } = await run(['baseline'], {}, { platform: 'win32', list: async () => [], windows: async () => [] });
    assert.equal(code, 3, text);
    assert.match(text, /could not read the window list \(no top-level window was found/);
    assert.deepEqual(await readdir(root), []);
  });

  it('both say how many top-level windows they read', async () => {
    const three = [TASKBAR, { ...TASKBAR, hwnd: 8 }, { ...TASKBAR, hwnd: 9 }];
    const made = await run(['baseline'], {}, { platform: 'win32', list: async () => [], windows: async () => three });
    assert.match(made.text, /baseline: 3 windows read/);
    const cleaned = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => three.slice(0, 2) });
    assert.equal(cleaned.code, 0, cleaned.text);
    assert.match(cleaned.text, /clean: 2 windows read/);
    assert.match((await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [TASKBAR] })).text, /clean: 1 window read/);
  });

  it('clean still ends a leftover process and exits 1 when the window list is empty', async () => {
    const left = [{ pid: 21, ppid: 4, name: 'AIM.exe', path: String.raw`C:\agent\ws\AIM.exe` }];
    const ended = [];
    const { code } = await run(['clean'], {}, { ...asWindows, list: async () => left.filter((p) => !ended.includes(p.pid)), windows: async () => [], end: async (pid) => { ended.push(pid); } });
    assert.equal(code, 1);
    assert.deepEqual(ended, [21]);
  });

  it('prints a title and a program name as plain text on ONE line: control characters and line breaks are removed, and a long title is cut', async () => {
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [] }));
    const hostile = { ...firewall, name: 'Pick\r\nerHost.exe', className: 'Shell_SystemDialog', title: `Windows Security\r\nLEFTOVER ghost pid 1\u0007\u001b[31m${'x'.repeat(500)}` };
    const { code, said } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [TASKBAR, hostile] });
    assert.equal(code, 1);
    const line = said.find((entry) => entry.startsWith('SYSTEM DIALOG'));
    assert.ok(line, 'the dialog is named');
    const isControl = (char) => char.codePointAt(0) < 32 || (char.codePointAt(0) >= 127 && char.codePointAt(0) <= 159);
    assert.ok(![...said.join('')].some((char) => isControl(char)), 'no control character reaches the console');
    assert.ok(said.every((entry) => !entry.includes('\n')), 'no entry holds a line break');
    assert.ok(!said.some((entry) => entry.startsWith('LEFTOVER ghost')), 'a title cannot add a console line');
    assert.ok(line.length < 900, 'a long title is cut');
  });

  it('words the cause as an example, since a "Windows Security" window may also be a credential or certificate prompt (still a failure of the lane)', async () => {
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [] }));
    const { code, text } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [TASKBAR, firewall] });
    assert.equal(code, 1);
    assert.match(text, /Windows shows this, for example, when a program with no firewall rule listens beyond loopback/);
    assert.match(text, /failure of the lane/);
  });

  it('also strips controls from the dialogs the baseline reports as already there', async () => {
    const hostile = { ...firewall, title: 'Windows Security\nLEFTOVER ghost' };
    await writeFile(path.join(root, BASELINE_FILE), JSON.stringify({ crashDialogs: [], systemDialogs: [hostile] }));
    const { code, said } = await run(['clean'], {}, { ...asWindows, workspace: root, list: async () => [], windows: async () => [TASKBAR, hostile] });
    assert.equal(code, 0);
    assert.ok(said.every((entry) => !entry.includes('\n')));
    const made = await run(['baseline'], {}, { platform: 'win32', list: async () => [], windows: async () => [TASKBAR, hostile] });
    assert.ok(made.said.every((entry) => !entry.includes('\n')));
  });
});

/** The files a module loads when it starts: the relative files its static imports name, all the way down, and the packages and built-ins. */
function staticImports(file, seen = new Map()) {
  if (seen.has(file)) return seen;
  const specifiers = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!/^(?:import|export|\})/.test(line)) continue;
    const named = / from (['"])([^'"]+)\1/.exec(line) ?? /^import (['"])([^'"]+)\1/.exec(line);
    if (named !== null) specifiers.push(named[2]);
  }
  seen.set(file, specifiers);
  for (const specifier of specifiers.filter((s) => s.startsWith('.'))) staticImports(path.join(path.dirname(file), specifier), seen);
  return seen;
}

describe('the module loads with Node alone', () => {
  const entry = path.join(import.meta.dirname, 'ci-desktop.mjs');

  it('imports only Node\'s own modules and files that do the same, all the way down: the steps that run before or without an install must still load it', () => {
    const loaded = staticImports(entry);
    assert.ok(loaded.size > 3, 'the import closure was read');
    for (const [file, specifiers] of loaded) {
      for (const specifier of specifiers) {
        assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `${path.basename(file)} imports ${specifier}`);
      }
    }
  });

  it('reads the update files with the yaml package, loaded when a command that checks content needs it', () => {
    assert.match(readFileSync(entry, 'utf8'), /await import\('yaml'\)/);
  });
});

describe('the command line', () => {
  it('exits 2 for an unknown command and for a command that needs VERSION without one', async () => {
    const unknown = await run(['frobnicate']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.text, /usage: ci-desktop\.mjs collect\|verify\|sums\|record-appimage\|collect-appimages\|stamp\|unstamp\|baseline\|clean/);
    for (const command of ['collect', 'verify', 'sums', 'stamp', 'record-appimage', 'collect-appimages']) {
      const missing = await run([command], { VERSION: '' });
      assert.equal(missing.code, 2, command);
      assert.match(missing.text, /needs VERSION/);
    }
  });

  it('says in its usage line that record-appimage takes ARCH', async () => {
    const unknown = await run(['frobnicate']);
    assert.match(unknown.text, /record-appimage needs ARCH/);
  });
});
