// Where the pieces of the installer's tool choice meet: the installer's generator (scripts/installer-components.mjs and apps/desktop/build/installer.nsh), the worker that reads
// the record the installer writes (apps/worker/src/tools.ts), and the lane's install check (scripts/install-check.mjs and install-check.ahk). Each piece has tests of its own; these
// fail when one of them moves without the others: a tool word, a key, the record's name, folder or first line, a heading or a box. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { URL } from 'node:url';
import { BRIDGE_KEYS } from './app-checks.mjs';
import { PRODUCT_NAME } from '../apps/desktop/electron-builder.config.mjs';
import { CLEAN_MINUTES, COMPONENTS_HEADING, DESKTOP_LINK_NAME, DRIVES, INSTALL_CHECK_MINUTES, RUN_BOX, SIGN_IN_BOX, makeContext, pageWordsOf, recordBytes, recordProblems, zipMarkerOf } from './install-check.mjs';
import { OPTIONAL_NAMES, RECORD_COMMENT, SHORTCUT_LINE, installerComponents, renderComponentsInclude } from './installer-components.mjs';
import { MARKER, loadManifest } from './tools-manifest.mjs';

const worker = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
const { LEFT_OUT_FILE, LEFT_OUT_ITEMS, LEFT_OUT_PROGRAMS, leftOutPrograms, parseLeftOut } = worker;

const sorted = (list) => [...list].toSorted((a, b) => a.localeCompare(b));
const read = (...parts) => readFileSync(new URL(`../${parts.join('/')}`, import.meta.url), 'utf8');

/** A server folder that holds the one fact the page's words need (ExifTool's package), for `pageWordsOf`. */
const SERVER_WITH_EXIFTOOL = mkdtempSync(path.join(tmpdir(), 'aim-agreement-server-'));
mkdirSync(path.join(SERVER_WITH_EXIFTOOL, 'worker', 'node_modules', 'exiftool-vendored.exe'), { recursive: true });
writeFileSync(path.join(SERVER_WITH_EXIFTOOL, 'worker', 'node_modules', 'exiftool-vendored.exe', 'package.json'), JSON.stringify({ name: 'exiftool-vendored.exe', version: '13.59.3' }));
process.on('exit', () => rmSync(SERVER_WITH_EXIFTOOL, { recursive: true, force: true }));

const bare = installerComponents({ manifest: loadManifest(), aimVersion: '1.19.18', exiftoolVersion: '13.59.3' });
/** The archives the build makes of the optional tools (the generator refuses a tool with none). */
const archives = Object.fromEntries(bare.optional.map(({ id }) => [id, { file: String.raw`C:\w\dist\desktop-tools\${id}.7z`, last: 'last.txt' }]));
const components = installerComponents({ manifest: loadManifest(), aimVersion: '1.19.18', exiftoolVersion: '13.59.3', archives });
const include = renderComponentsInclude(components);
const installer = read('apps', 'desktop', 'build', 'installer.nsh');
const drive = read('scripts', 'install-check.ahk');

/** The block of a generated macro, between its `!macro` line and `!macroend`. */
const macro = (name) => new RegExp(String.raw`^!macro ${name}\n([\s\S]*?)^!macroend$`, 'm').exec(include)?.[1] ?? '';
/** The value of a `!define NAME "value"` line of a source, with NSIS's `\\` for a backslash left as written. */
const defined = (source, name) => new RegExp(String.raw`^\s*!define ${name} "([^"]*)"$`, 'm').exec(source)?.[1];

describe('the installer\'s tool words and the worker\'s', () => {
  it('are the same keys with the same word each: the installer\'s OPTIONAL_NAMES equal the worker\'s LEFT_OUT_ITEMS', () => {
    assert.deepEqual(sorted(Object.keys(OPTIONAL_NAMES)), sorted(Object.keys(LEFT_OUT_ITEMS)));
    for (const [key, word] of Object.entries(OPTIONAL_NAMES)) assert.equal(LEFT_OUT_ITEMS[key], word, `the word for '${key}'`);
  });

  it('are the page\'s optional lines: one line per key, labelled with that word', () => {
    assert.deepEqual(components.optional.map((line) => line.id), Object.keys(LEFT_OUT_ITEMS));
    for (const line of components.optional) assert.equal(line.label, LEFT_OUT_ITEMS[line.id], line.id);
  });

  it('name no key the worker has no programs for, and leave none out', () => {
    assert.deepEqual(sorted(Object.keys(OPTIONAL_NAMES)), sorted(Object.keys(LEFT_OUT_PROGRAMS)));
  });
});

describe('the record the installer writes and the worker reads', () => {
  const tickedOff = components.optional.map((line) => line.id);
  /** What the generated install section writes when every optional tool was unticked: the comment line, then one key per line, each ended CRLF (read from the generated text, not rebuilt from the table). */
  const written = () => {
    const block = macro('aimWriteLeftOut');
    const first = /FileWrite \$0 "(.*)\$\\r\$\\n"$/m.exec(block)?.[1];
    const keys = [...block.matchAll(/StrCpy \$R9 "\$R9([a-z]+)\$\\r\$\\n"/g)].map((match) => match[1]);
    assert.ok(first !== undefined && keys.length > 0, 'the macro writes a comment line and some keys');
    return [first, ...keys].map((line) => `${line}\r\n`).join('');
  };

  it('is named, kept and started as the worker reads it: the file name, its folder, and a first line that is a comment to the worker', () => {
    const relative = defined(include, 'AIM_RECORD_PATH');
    assert.equal(path.win32.basename(relative ?? ''), LEFT_OUT_FILE);
    assert.equal(path.win32.dirname(relative ?? ''), String.raw`resources\aim\tools\win32-x64`, 'the folder the desktop shell gives the worker as AIM_BUNDLED_TOOLS_DIR');
    assert.match(read('apps', 'desktop', 'src', 'server.ts'), /AIM_BUNDLED_TOOLS_DIR: p\.join\(options\.aimDir, 'tools', `win32-\$\{options\.arch\}`\)/);
    assert.ok(RECORD_COMMENT.startsWith('#'), 'the worker skips a line that starts with #');
    assert.ok(written().startsWith(`${RECORD_COMMENT}\r\n`));
    assert.deepEqual(parseLeftOut(RECORD_COMMENT), { keys: [], unknown: [] });
  });

  it('is read by the install check at the path the installer writes: the check\'s record path, relative to the install folder, is the installer\'s AIM_RECORD_PATH', () => {
    const program = String.raw`C:\Users\x\AppData\Local\Programs\AIM`;
    const { paths } = makeContext({ env: { LOCALAPPDATA: String.raw`C:\Users\x\AppData\Local` }, installer: String.raw`C:\w\AIM-1.19.18-win-x64-setup.exe`, expected: { required: [], optional: [] }, log: () => undefined });
    assert.equal(paths.program, program);
    assert.equal(path.win32.relative(program, paths.record), defined(include, 'AIM_RECORD_PATH'));
  });

  it('has only keys the worker knows and every key the page can untick: the generator\'s possible keys are the worker\'s LEFT_OUT_PROGRAMS keys', () => {
    const text = written();
    const parsed = parseLeftOut(text);
    assert.deepEqual(parsed.unknown, [], 'no word of the record is unknown to the worker');
    assert.deepEqual(sorted(parsed.keys), sorted(Object.keys(LEFT_OUT_PROGRAMS)));
    assert.deepEqual(sorted(tickedOff), sorted(Object.keys(LEFT_OUT_PROGRAMS)));
  });

  it('reads back as the programs of each tool: the worker, given the generated record in the folder the installer names, leaves out every program of every key', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'left-out-agreement-'));
    try {
      writeFileSync(path.join(folder, path.win32.basename(defined(include, 'AIM_RECORD_PATH') ?? '')), written());
      const lines = [];
      const left = leftOutPrograms(folder, (line) => lines.push(line));
      assert.deepEqual(lines, []);
      assert.deepEqual(sorted(left), sorted(Object.values(LEFT_OUT_PROGRAMS).flat()));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('is the record the install check expects, byte for byte, and under the name it looks for', () => {
    assert.deepEqual(Buffer.from(written(), 'latin1'), recordBytes(tickedOff));
    assert.deepEqual(recordProblems(Buffer.from(written(), 'latin1'), tickedOff), []);
    assert.ok(recordProblems(undefined, tickedOff)[0].startsWith(`${LEFT_OUT_FILE} `), 'the check names the file as the worker does');
    for (const subset of [[], ['hugin'], ['rclone', 'dnglab']]) {
      const folder = mkdtempSync(path.join(tmpdir(), 'left-out-agreement-'));
      try {
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, LEFT_OUT_FILE), recordBytes(subset));
        assert.deepEqual(sorted(leftOutPrograms(folder, () => undefined)), sorted(subset.flatMap((key) => LEFT_OUT_PROGRAMS[key])), subset.join(' '));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
  });
});

describe('the install check and the installer\'s words', () => {
  it('look for the components page\'s heading and the Finish page\'s two boxes as installer.nsh sets them', () => {
    assert.equal(defined(installer, 'MUI_PAGE_HEADER_TEXT'), COMPONENTS_HEADING);
    assert.equal(defined(installer, 'MUI_FINISHPAGE_RUN_TEXT'), RUN_BOX);
    assert.equal(defined(installer, 'MUI_FINISHPAGE_SHOWREADME_TEXT'), SIGN_IN_BOX);
  });

  it('drive the same two boxes by the same words in the AutoHotkey script', () => {
    assert.ok(drive.includes(`["${RUN_BOX}", "${SIGN_IN_BOX}"]`), 'the script lists the boxes it reads');
    assert.ok(drive.includes(`SetBox(win, "${RUN_BOX}"`));
    assert.ok(drive.includes(`SetBox(win, "${SIGN_IN_BOX}"`));
    assert.ok(drive.includes(`text = "${RUN_BOX}"`) && drive.includes(`text = "${SIGN_IN_BOX}"`), 'the script tells the Finish page by those two boxes');
    assert.ok(drive.includes(`ControlGetText(h) = "${COMPONENTS_HEADING}"`), 'and the components page by its heading');
  });

  it('expect the lines the generator makes: four required ones, then the optional ones, then the Desktop shortcut line, ten in all, which is the tree the script reads', () => {
    assert.deepEqual(components.required.map((line) => line.label), ['AIM', 'Node.js', 'ExifTool', 'Visual C++ Runtime']);
    assert.equal(components.required.length + components.optional.length + 1, 10);
    assert.match(drive, /ten lines in the tree/);
    const page = pageWordsOf({ version: '1.19.18', serverDir: SERVER_WITH_EXIFTOOL });
    assert.deepEqual(page.shortcut, { id: SHORTCUT_LINE.id, label: SHORTCUT_LINE.label }, 'the check expects the last line the generator makes');
  });

  it('make and look for the desktop shortcut by the same words: the line the drive ticks, its section, the shortcut\'s file name (the product\'s) and the marker each tool has in the zip', () => {
    assert.equal(DRIVES.new.changes.find((change) => change.id === SHORTCUT_LINE.id)?.line, SHORTCUT_LINE.label);
    assert.ok(include.includes(`Section /o "${SHORTCUT_LINE.label}" AIM_SEC_DESKTOP`), 'an unticked section');
    assert.ok(installer.includes('SectionGetFlags ${AIM_SEC_DESKTOP}'), 'installer.nsh reads the same section');
    assert.equal(DESKTOP_LINK_NAME, `${PRODUCT_NAME}.lnk`, 'the packager names the shortcut after the product (SHORTCUT_NAME)');
    assert.ok(installer.includes('"$DESKTOP\\${SHORTCUT_NAME}.lnk"'), 'and the installer looks for the same file');
    for (const id of Object.keys(LEFT_OUT_ITEMS)) assert.equal(zipMarkerOf(id), `resources/aim/tools/win32-x64/${id}/${MARKER}`);
  });

  it('refuse /allusers where the installer does: the argument the check passes is the one installer.nsh refuses, and it quits with a non-zero level', () => {
    const hook = /!macro preInit\n([\s\S]*?)!macroend/.exec(installer)?.[1] ?? '';
    assert.ok(hook.includes('"/allusers"'));
    assert.match(hook, /SetErrorLevel 1\s+Quit/);
    assert.match(read('scripts', 'install-check.mjs'), /ALL_USERS_ARGS = \['\/allusers', '\/S'\]/);
  });
});

describe('the Windows lane and the pieces it runs', () => {
  const lane = read('Jenkinsfile');
  const desktop = lane.slice(lane.indexOf("onAgentSoon('windows-desktop'"), lane.indexOf('if (leftover != null)'));
  const minutesOf = (stage) => Number(new RegExp(String.raw`stageTimeout\('${stage}', (\d+)\)`).exec(desktop)?.[1]);

  it('gives the install check and its --clean the minutes the check\'s own table of waits asks for, and puts the --clean first in the finally after the archive of the kept logs, before the desktop\'s clean-up', () => {
    assert.equal(minutesOf('Windows app: install check'), INSTALL_CHECK_MINUTES);
    assert.equal(minutesOf('Windows app: install check clean'), CLEAN_MINUTES);
    // The lane's own finally is the one that holds the --clean stage (the stash step above it has a finally of its own, nested): the last `} finally {` before that stage.
    const cleanAt = desktop.indexOf("stage('Windows app: install check clean')");
    const finallyAt = desktop.lastIndexOf('} finally {', cleanAt);
    assert.ok(finallyAt > 0 && cleanAt > finallyAt, 'the --clean stage is inside a finally');
    assert.ok(desktop.slice(finallyAt, cleanAt).replaceAll(/\s+/g, ' ').match(/^\} finally \{ archiveSmokeLogs\('dist\/desktop-smoke-logs\/\*\*'\) try \{\s*$/), 'it comes right after the archive of the logs the app check kept, the first things the finally does, in its own try');
    assert.ok(finallyAt > desktop.indexOf("stage('Windows app: collect')"), 'the lane\'s finally, after its stages, not the nested one');
    assert.ok(cleanAt < desktop.indexOf("stage('Windows app: leave the desktop clean')"));
    assert.ok(desktop.includes("script: 'node scripts/install-check.mjs --clean'") && desktop.includes("bat 'node scripts/install-check.mjs'"));
  });

  it('asks the lane for at least its stages\' bounds, the ten minutes to start and five between stages', () => {
    const stages = [...desktop.matchAll(/stageTimeout\('[^']+', (\d+)\)/g)].map((match) => Number(match[1]));
    const total = Number(/onAgentSoon\('windows-desktop', 10, (\d+)\)/.exec(lane)?.[1]);
    assert.ok(stages.length >= 15 && stages.every((minutes) => minutes > 0));
    assert.ok(stages.reduce((sum, minutes) => sum + minutes, 0) + 10 + 5 <= total, `the stages add up to ${stages.reduce((sum, minutes) => sum + minutes, 0)}, the lane has ${total}`);
  });

  it('runs the app\'s smoke before the build and the install check after it, and the smoke judges the bridge the page checks for: the same twenty-two members', () => {
    const order = ['Windows app: preflight:app', 'Windows app: build:desktop', 'Windows app: install check', 'Windows app: collect'].map((name) => desktop.indexOf(`stage('${name}')`));
    assert.deepEqual(order, [...order].toSorted((a, b) => a - b));
    assert.ok(order.every((at) => at > 0));
    const page = read('apps', 'web', 'src', 'lib', 'desktop.ts');
    const calls = /\[((?:'[A-Za-z]+',? ?)+)\]\.every\(\(name\) => isCallable/.exec(page)?.[1].match(/[A-Za-z]+/g) ?? [];
    assert.deepEqual(sorted([...calls, 'version', 'platform', 'importFolderNote', 'sandboxOff', 'menuEntry', 'installKind']), sorted(BRIDGE_KEYS), 'the web checks for every member the smoke expects');
    assert.equal(BRIDGE_KEYS.length, 22);
    assert.match(read('scripts', 'preflight-app.mjs'), /settingsPushLine\(report\.page\.settingsPush\)/);
  });
});
