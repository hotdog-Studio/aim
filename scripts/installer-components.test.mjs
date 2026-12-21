// Tests for scripts/installer-components.mjs: the installer's list of what AIM installs, generated from the tools manifest, the packager's Electron pin and the installed
// ExifTool package, as the NSIS text apps/desktop/build/installer.nsh includes. The installer's own behaviour is checked by hand (and by the platform build's compile); what is
// pinned here is that the list IS the manifest's, word for word and in its order. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ELECTRON_VERSION } from '../apps/desktop/packager-pins.mjs';
import {
  COMPONENTS_FILE,
  INCLUDE_NAME,
  MAX_DESCRIPTION_CHARS,
  MAX_LABEL_CHARS,
  OPTIONAL_NAMES,
  SHORTCUT_LINE,
  TOOL_WORDS,
  exiftoolVersionOf,
  installerComponents,
  installingLine,
  nsisString,
  renderComponentsInclude,
  toolSizesKb,
  writeComponentsInclude,
} from './installer-components.mjs';
import { loadManifest, platformKey, toolsOf } from './tools-manifest.mjs';

const manifest = loadManifest();
const KEY = platformKey('win32', 'x64');
const shipped = Object.entries(toolsOf(manifest, KEY)).filter(([, tool]) => tool.ships !== false);
/** The archives the build made, as `makeToolArchives` answers: where each is and the last file it lists. */
const archives = Object.fromEntries(shipped.map(([id]) => [id, { file: `C:\\w\\dist\\desktop-tools\\${id}.7z`, last: id === 'hugin' ? String.raw`share\zz\last.txt` : `${id}-last.txt` }]));
const inputs = { manifest, key: KEY, aimVersion: '1.19.18', electronVersion: ELECTRON_VERSION, exiftoolVersion: '13.59.3', archives };
const list = installerComponents(inputs);
const text = renderComponentsInclude(list);
const scratch = () => mkdtempSync(path.join(tmpdir(), 'aim-components-'));
const { structuredClone } = globalThis;
const clone = () => structuredClone(manifest);

describe('the components the installer lists', () => {
  it('has, as its optional ones, exactly the manifest\'s win32-x64 tools that ship, in the manifest\'s order (ascmhl is a test-only tool and is not one)', () => {
    assert.deepEqual(
      list.optional.map((c) => c.id),
      shipped.map(([name]) => name),
    );
    assert.deepEqual(list.optional.map((c) => c.id), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin']);
    assert.ok(!list.optional.some((c) => c.id === 'ascmhl'));
  });

  it('names each optional line by its one word, exported for whoever tells the person which box to tick: ffmpeg, rclone, restic, dnglab and Hugin, the version being in the description', () => {
    assert.deepEqual(list.optional.map((c) => c.label), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'Hugin']);
    assert.deepEqual(OPTIONAL_NAMES, { ffmpeg: 'ffmpeg', rclone: 'rclone', restic: 'restic', dnglab: 'dnglab', hugin: 'Hugin' });
    assert.ok(Object.isFrozen(OPTIONAL_NAMES));
    for (const component of list.optional) assert.equal(component.label, OPTIONAL_NAMES[component.id]);
  });

  it('has four required ones: AIM with Electron, AIM\'s own Node.js, ExifTool and the Microsoft Visual C++ Runtime 2015-2022', () => {
    assert.deepEqual(
      list.required.map((c) => c.id),
      ['aim', 'node', 'exiftool', 'vcruntime'],
    );
    assert.deepEqual(
      list.required.map((c) => c.label),
      ['AIM', 'Node.js', 'ExifTool', 'Visual C++ Runtime'],
    );
  });

  it('ends with the desktop shortcut: a line of its own after the tools, in the same plain words, named desktop (its section is AIM_SEC_DESKTOP)', () => {
    assert.deepEqual(list.shortcut, SHORTCUT_LINE);
    assert.equal(list.shortcut.id, 'desktop');
    assert.equal(list.shortcut.label, 'Desktop shortcut');
    assert.match(list.shortcut.description, /^A shortcut to AIM on your desktop\./);
    assert.match(list.shortcut.description, /Start menu/);
    assert.ok(Object.isFrozen(SHORTCUT_LINE));
  });

  it('gives every line a short label (the tree is 98 dialog units wide and clips what does not fit) and a description that fits the description box with all four facts', () => {
    for (const component of [...list.required, ...list.optional, list.shortcut]) {
      assert.ok(component.label.length <= MAX_LABEL_CHARS, `${component.id}: label of ${component.label.length} characters`);
      assert.ok(component.description.length <= MAX_DESCRIPTION_CHARS, `${component.id}: description of ${component.description.length} characters`);
    }
    assert.equal(MAX_DESCRIPTION_CHARS, 190);
    assert.equal(MAX_LABEL_CHARS, 24);
  });

  it('carries each tool\'s archive and the last file it lists on the tool\'s line, and none on a tool the build made no archive for', () => {
    for (const component of list.optional) assert.deepEqual({ archive: component.archive, last: component.last }, { archive: archives[component.id].file, last: archives[component.id].last }, component.id);
    const without = installerComponents({ ...inputs, archives: {} });
    assert.ok(without.optional.every((component) => component.archive === undefined && component.last === undefined));
  });

  it('refuses a description over the box\'s cap, as the build would meet it, naming the line', () => {
    const m = clone();
    toolsOf(m, KEY).restic.builtBy = { ...toolsOf(m, KEY).restic.builtBy, name: 'the restic project and a name so long that the description box could not hold it with the version, the use, the licence and the builder' };
    assert.throws(() => installerComponents({ ...inputs, manifest: m }), /the description of 'restic' is \d+ characters, over the box's 190/);
  });

  it('takes each optional one\'s version, licence and builder from the manifest', () => {
    for (const [name, tool] of shipped) {
      const component = list.optional.find((c) => c.id === name);
      assert.ok(component.description.startsWith(`${component.label} ${tool.version}`), `${name}: the description says the version`);
      assert.ok(component.description.includes(`${tool.licence} licence.`), `${name}: the licence`);
      assert.ok(component.description.includes(`Built by ${tool.builtBy.name}`), `${name}: who built it`);
      assert.equal(component.description.includes('(a third party)'), tool.builtBy.thirdParty, `${name}: a third-party build says so`);
    }
  });

  it('says for each optional one what AIM uses it for and what stops working without it', () => {
    const without = Object.fromEntries(list.optional.map((c) => [c.id, c.description]));
    assert.match(without.ffmpeg, /video thumbnails and the video and timelapse transforms/);
    assert.match(without.hugin, /HDR, focus-stack and panorama transforms/);
    assert.match(without.rclone, /rclone exporter and the rclone source \(and restic repositories reached through rclone\)/);
    assert.match(without.restic, /restic exporter/);
    assert.match(without.dnglab, /DNG transform/);
    for (const component of list.optional) assert.match(component.description, /without it (?:these|they) stop working/, component.id);
  });

  it('names the second program of the one that brings two (ffmpeg with ffprobe) and does not list Hugin\'s nine, which the box cannot hold', () => {
    assert.match(list.optional.find((c) => c.id === 'ffmpeg').description, /^ffmpeg 9\.0\.2 with ffprobe\./);
    assert.doesNotMatch(list.optional.find((c) => c.id === 'hugin').description, /align_image_stack/);
  });

  it('gives the required ones the facts of the manifest and the notices: versions, licence, builder, and that they are always installed', () => {
    const [aim, node, exiftool, runtime] = list.required;
    assert.match(aim.description, /^AIM 1\.19\.18, the app itself \(window, tray, server\), with Electron 45\.3\.4/);
    assert.match(aim.description, /MIT licence/);
    assert.match(aim.description, /Built by Thomas Southcott and the Electron project/);
    assert.match(node.description, /^Node\.js 24\.22\.3/);
    assert.match(node.description, /MIT licence\./);
    assert.match(node.description, /Built by the Node\.js project/);
    assert.match(exiftool.description, /^ExifTool 13\.59\.3 \(exiftool-vendored\.exe\)/);
    assert.match(exiftool.description, /Built by Phil Harvey/);
    assert.match(runtime.description, new RegExp(`^Microsoft Visual C\\+\\+ Runtime 2015-2022 \\(Hugin ${toolsOf(manifest, KEY).hugin.version.replaceAll('.', '\\.')}'s copy\\)`));
    assert.match(runtime.description, /Microsoft's licence\. Built by Microsoft/);
    for (const component of list.required) assert.match(component.description, /Always installed\.$/, component.id);
  });

  it('refuses a manifest tool it has no words for, instead of showing it with no explanation', () => {
    const m = clone();
    toolsOf(m, KEY).gimp = { ...toolsOf(m, KEY).rclone, provides: ['gimp'] };
    assert.throws(() => installerComponents({ ...inputs, manifest: m }), /no words for the tool 'gimp'/);
  });

  it('does not ask for words for a tool that does not ship', () => {
    const m = clone();
    toolsOf(m, KEY).testonly = { ...toolsOf(m, KEY).ascmhl, provides: ['testonly'] };
    assert.deepEqual(
      installerComponents({ ...inputs, manifest: m }).optional.map((c) => c.id),
      shipped.map(([name]) => name),
    );
  });

  it('keeps words for exactly the tools the manifest has (a word with no tool is a leftover)', () => {
    assert.deepEqual(Object.keys(TOOL_WORDS).toSorted(), shipped.map(([name]) => name).toSorted());
  });

  it('refuses a manifest with no key for the platform, no Node entry or no runtime entry, and a missing version', () => {
    assert.throws(() => installerComponents({ ...inputs, key: 'linux-x64' }), /no words|not a Windows|only the Windows/i);
    const noNode = clone();
    delete noNode.platforms[KEY].node;
    assert.throws(() => installerComponents({ ...inputs, manifest: noNode }), /no Node entry/);
    const noRuntime = clone();
    delete toolsOf(noRuntime, KEY).hugin.runtime;
    assert.throws(() => installerComponents({ ...inputs, manifest: noRuntime }), /Visual C\+\+ runtime/);
    assert.throws(() => installerComponents({ ...inputs, exiftoolVersion: undefined }), /ExifTool version/);
    assert.throws(() => installerComponents({ ...inputs, aimVersion: '' }), /AIM version/);
  });
});

describe('the NSIS text', () => {
  it('declares one section per component, the required ones read-only (ticked and greyed) and the optional ones ticked by default', () => {
    const sections = [...text.matchAll(/^Section (\/o )?"([^"]+)" (AIM_SEC_\w+)\n((?: {2}.*\n)*)SectionEnd$/gm)];
    assert.equal(sections.length, 10);
    assert.deepEqual(
      sections.map((s) => s[3]),
      ['AIM_SEC_AIM', 'AIM_SEC_NODE', 'AIM_SEC_EXIFTOOL', 'AIM_SEC_VCRUNTIME', 'AIM_SEC_FFMPEG', 'AIM_SEC_RCLONE', 'AIM_SEC_RESTIC', 'AIM_SEC_DNGLAB', 'AIM_SEC_HUGIN', 'AIM_SEC_DESKTOP'],
    );
    for (const section of sections.slice(0, 4)) assert.match(section[4], /SectionIn RO/, section[3]);
    for (const section of sections.slice(4)) assert.equal(section[4], '', `${section[3]} has no commands: what it does is done after the files are written`);
    assert.deepEqual(
      sections.map((s) => s[2]),
      [...list.required, ...list.optional, list.shortcut].map((c) => c.label),
    );
    assert.deepEqual(sections.filter((s) => s[1] !== undefined).map((s) => s[3]), ['AIM_SEC_DESKTOP'], 'only the desktop shortcut starts unticked (/o); the tools are ticked by default');
  });

  it('says how many sections there are, so the packager\'s own section (the next index) can be hidden', () => {
    assert.match(text, /^!define AIM_SECTION_COUNT 10$/m);
  });

  it('describes every section for the description box: required then optional, text escaped for NSIS', () => {
    const block = /^!macro aimComponentDescriptions\n([\s\S]*?)^!macroend$/m.exec(text)?.[1] ?? '';
    assert.match(block, /!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN/);
    assert.match(block, /!insertmacro MUI_FUNCTION_DESCRIPTION_END/);
    for (const component of [...list.required, ...list.optional, list.shortcut]) {
      assert.ok(block.includes(`!insertmacro MUI_DESCRIPTION_TEXT \${AIM_SEC_${component.id.toUpperCase()}} "${nsisString(component.description)}"`), component.id);
    }
  });

  it('turns a left-out line of the record into an unticked section, once per optional tool and never for a required one', () => {
    const block = /^!macro aimUnselectLeftOut\n([\s\S]*?)^!macroend$/m.exec(text)?.[1] ?? '';
    for (const component of list.optional) {
      assert.ok(block.includes(`\${if} $1 == "${component.id}"`), component.id);
      assert.ok(block.includes(`SectionSetFlags \${AIM_SEC_${component.id.toUpperCase()}}`), component.id);
    }
    assert.equal(/\$1 == "(?:aim|node|exiftool|vcruntime)"/.test(block), false);
  });

  it('writes the record in the form the installer reads: the comment line, then one line per left-out tool in the manifest\'s order, each ended CRLF, in the platform\'s tools folder', () => {
    const block = /^!macro aimWriteLeftOut\n([\s\S]*?)^!macroend$/m.exec(text)?.[1] ?? '';
    assert.ok(block.includes(String.raw`FileWrite $0 "# Written by AIM's installer: the tools left out at install, one per line.$\r$\n"`));
    const keys = [...block.matchAll(/StrCpy \$R9 "\$R9([a-z]+)\$\\r\$\\n"/g)].map((m) => m[1]);
    assert.deepEqual(keys, list.optional.map((c) => c.id));
    for (const component of list.optional) {
      assert.ok(block.includes(`RMDir /r "$INSTDIR\\resources\\aim\\tools\\win32-x64\\${component.id}"`), component.id);
    }
    assert.ok(block.includes(String.raw`FileOpen $0 "$INSTDIR\${AIM_RECORD_PATH}" w`));
    assert.match(text, /^!define AIM_RECORD_PATH "resources\\aim\\tools\\win32-x64\\left-out-at-install\.txt"$/m);
  });

  it('opens and writes the record before it removes any folder, checks that it did, and on a failure removes nothing, says so (a message that a silent run answers) and takes the record away', () => {
    const lines = (/^!macro aimWriteLeftOut\n([\s\S]*?)^!macroend$/m.exec(text)?.[1] ?? '').split('\n').map((l) => l.trim());
    const at = (needle) => lines.findIndex((l) => l.startsWith(needle));
    const open = at('FileOpen $0');
    const close = at('FileClose $0');
    const failed = lines.indexOf('${if} ${Errors}');
    const otherwise = lines.indexOf('${else}');
    assert.ok(open > 0 && open === at('ClearErrors') + 1, 'the error flag is cleared just before the record is opened');
    assert.ok(open < close && close < failed && failed < otherwise, 'opened, written and closed, then checked');
    assert.ok(lines.slice(0, otherwise).every((l) => !l.startsWith('RMDir')), 'no folder is removed before the record is safely written, nor when it was not');
    assert.deepEqual(lines.slice(failed + 1, otherwise).map((l) => l.split(' ')[0]), ['Delete', 'DetailPrint', 'MessageBox']);
    assert.match(lines.slice(failed + 1, otherwise).join('\n'), /MessageBox MB_OK\|MB_ICONEXCLAMATION ".*show them as missing instead of left out.*is not removed.*" \/SD IDOK/);
    assert.equal(lines.slice(otherwise).filter((l) => l.startsWith('RMDir /r')).length, list.optional.length, 'every folder removal is in the branch where the record was written');
    // each removal is checked: when the folder is still there (a file in use) the install log says so, with no message (the record stands)
    const removals = lines.map((l, i) => (l.startsWith('RMDir /r') ? i : -1)).filter((i) => i > 0);
    for (const i of removals) {
      const folder = /RMDir \/r "([^"]+)"/.exec(lines[i])?.[1];
      assert.equal(lines[i + 1], `\${if} \${FileExists} "${folder}\\*.*"`, folder);
      assert.match(lines[i + 2], /^DetailPrint "AIM could not remove .* fully: .*"$/, folder);
      assert.equal(lines[i + 3], '${endif}');
    }
    assert.equal(removals.length, list.optional.length);
    assert.equal(lines.slice(otherwise).filter((l) => l.startsWith('MessageBox')).length, 0, 'no message for a folder left behind');
  });

  it('adds what it unpacked to the Apps list\'s EstimatedSize, when sizes are known (the packager measured the files it installs, which leave the tools out): the same value of its uninstall key, plus the kilobytes of each tool unpacked, and nothing is subtracted for a tool left out', () => {
    const plain = /^!macro aimInstallTools\n([\s\S]*?)^!macroend$/m.exec(text)?.[1] ?? '';
    assert.equal(/EstimatedSize/.test(plain), false, 'no sizes given, nothing to add');
    const sized = renderComponentsInclude(installerComponents({ ...inputs, sizes: { ffmpeg: 100, rclone: 20, restic: 3, dnglab: 4, hugin: 500 } }));
    const lines = (/^!macro aimInstallTools\n([\s\S]*?)^!macroend$/m.exec(sized)?.[1] ?? '').split('\n').map((l) => l.trim());
    assert.equal(lines[0], 'StrCpy $R8 0', 'the count starts at nothing');
    for (const [name, kb] of [['ffmpeg', 100], ['rclone', 20], ['restic', 3], ['dnglab', 4], ['hugin', 500]]) {
      const at = lines.indexOf(`IntOp $R8 $R8 + ${kb}`);
      assert.ok(at > 0, name);
      assert.equal(lines[at - 1], '${else}', `${name}: counted only when the tool was unpacked`);
    }
    const read = lines.indexOf('ReadRegDWORD $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" EstimatedSize');
    assert.ok(read > lines.lastIndexOf('IntOp $R8 $R8 + 500'), 'after every tool');
    assert.equal(lines[read - 1], 'ClearErrors');
    assert.ok(lines.includes('IntOp $0 $0 + $R8'));
    assert.ok(lines.includes('WriteRegDWORD SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" EstimatedSize $0'));
    assert.ok(lines.includes('${if} $R8 > 0'));
    assert.equal(/EstimatedSize/.test(/^!macro aimWriteLeftOut\n([\s\S]*?)^!macroend$/m.exec(sized)?.[1] ?? ''), false, 'the record\'s macro no longer touches it');
  });

  it('sizes the sections from the folders when sizes are given, and gives the packager\'s section what the packager measured, which leaves the tools out', () => {
    const sized = renderComponentsInclude(installerComponents({ ...inputs, sizes: { ffmpeg: 205716, rclone: 83501, restic: 30921, dnglab: 12797, hugin: 130130 } }));
    const block = /^!macro aimSectionSizes\n([\s\S]*?)^!macroend$/m.exec(sized)?.[1] ?? '';
    assert.match(block, /!ifdef APP_64_UNPACKED_SIZE/);
    assert.match(block, /SectionSetSize \$\{AIM_SEC_FFMPEG\} 205716/);
    assert.match(block, /SectionSetSize \$\{AIM_SEC_HUGIN\} 130130/);
    assert.doesNotMatch(block, /AIM_CORE_KB|define \/math/, 'the packager\'s number is no longer reduced by the tools: its archive has none');
    assert.match(block, /SectionSetSize \$\{AIM_SECTION_COUNT\} \$\{APP_64_UNPACKED_SIZE\}/);
    assert.match(text, /^!macro aimSectionSizes\n!macroend$/m, 'no sizes given: the macro is empty');
  });

  describe('the unpacking of the tools (aimInstallTools)', () => {
    const macro = /^!macro aimInstallTools\n([\s\S]*?)^!macroend$/m.exec(text)?.[1] ?? '';
    const raw = macro.split('\n');
    const lines = raw.map((l) => l.trim());
    /** The lines of one tool's block: from its first `SectionGetFlags` to the line that closes its `${if} $0 == 1` (two spaces in, as the generator writes it). */
    const blockOf = (id) => {
      const start = lines.indexOf(`SectionGetFlags \${AIM_SEC_${id.toUpperCase()}} $0`);
      assert.ok(start >= 0, `${id} has a block`);
      const end = raw.indexOf('  ${endif}', start);
      return lines.slice(start, end + 1);
    };

    it('has a block for each optional tool, in the manifest\'s order, which runs only when the tool\'s box is ticked', () => {
      const order = lines.map((l, index) => (l.startsWith('SectionGetFlags') && lines[index + 1] === 'IntOp $0 $0 & 1' ? /AIM_SEC_(\w+)/.exec(l)?.[1].toLowerCase() : undefined)).filter(Boolean);
      assert.deepEqual(order, list.optional.map((c) => c.id));
      for (const component of list.optional) {
        const block = blockOf(component.id);
        assert.deepEqual(block.slice(0, 3), [`SectionGetFlags \${AIM_SEC_${component.id.toUpperCase()}} $0`, 'IntOp $0 $0 & 1', '${if} $0 == 1'], component.id);
      }
    });

    it('says what it does on the status text, one line for each tool: Installing <the tool\'s word>… (the word of the components page: ffmpeg, rclone, restic, dnglab, Hugin), set apart and put back like the other status lines', () => {
      assert.equal(installingLine('Hugin'), 'Installing Hugin\u2026');
      for (const component of list.optional) {
        const block = blockOf(component.id);
        assert.deepEqual(block.slice(3, 6), ['SetDetailsPrint textonly', `DetailPrint "Installing ${component.label}\u2026"`, 'SetDetailsPrint lastused'], component.id);
      }
      assert.deepEqual(
        lines.filter((l) => l.startsWith('DetailPrint "Installing')),
        ['ffmpeg', 'rclone', 'restic', 'dnglab', 'Hugin'].map((word) => `DetailPrint "Installing ${word}\u2026"`),
      );
    });

    it('carries the tool\'s archive uncompressed again (as the packager does its own), unpacks it into the tool\'s own folder with the plugin the packager unpacks the app with, and deletes the archive', () => {
      for (const component of list.optional) {
        const block = blockOf(component.id);
        const folder = `$INSTDIR\\resources\\aim\\tools\\win32-x64\\${component.id}`;
        const file = block.findIndex((l) => l.startsWith('File /oname='));
        assert.equal(block[file], `File /oname=$PLUGINSDIR\\aim-tool.7z "${archives[component.id].file}"`, component.id);
        assert.deepEqual(block.slice(file - 3, file), ['!ifdef COMPRESS', 'SetCompress off', '!endif'], 'the archive is stored, not compressed again');
        assert.deepEqual(block.slice(file + 1, file + 4), ['!ifdef COMPRESS', 'SetCompress "${COMPRESS}"', '!endif'], 'and the packager\'s setting is given back');
        const out = block.indexOf(`SetOutPath "${folder}"`);
        const extract = block.indexOf('Nsis7z::Extract "$PLUGINSDIR\\aim-tool.7z"');
        assert.ok(file < out && out < extract, `${component.id}: the archive is carried, the folder made current, then unpacked into it`);
        assert.ok(block.indexOf('Delete "$PLUGINSDIR\\aim-tool.7z"') > extract, 'the archive is deleted after');
        assert.equal(block[block.indexOf('Delete "$PLUGINSDIR\\aim-tool.7z"') + 1], 'SetOutPath "$INSTDIR"', 'the output folder is given back');
      }
    });

    it('removes a stale folder of the tool before it unpacks into it: the last-file check cannot be satisfied by what an old uninstaller left', () => {
      for (const component of list.optional) {
        const block = blockOf(component.id);
        const folder = `$INSTDIR\\resources\\aim\\tools\\win32-x64\\${component.id}`;
        const out = block.indexOf(`SetOutPath "${folder}"`);
        assert.equal(block[out - 1], `RMDir /r "${folder}"`, component.id);
        assert.ok(block.indexOf('File /oname=$PLUGINSDIR\\aim-tool.7z') < out - 1, 'after the archive is carried, so a failed carry leaves the old folder');
      }
    });

    it('leaves the stack as it found it whatever the plugin pushes: a marker is pushed before, and when the plugin left an answer above it, that is taken and the marker too', () => {
      const block = blockOf('rclone');
      const push = block.indexOf('Push "aim-nothing-pushed"');
      assert.ok(push > block.indexOf('SetOutPath "$INSTDIR\\resources\\aim\\tools\\win32-x64\\rclone"') && block[push + 1].startsWith('Nsis7z::Extract'));
      assert.deepEqual(block.slice(push + 2, push + 7), ['Pop $1', '${if} $1 != "aim-nothing-pushed"', 'Pop $1', '${endif}', 'Delete "$PLUGINSDIR\\aim-tool.7z"']);
    });

    it('tells a tool that did not finish unpacking by the last file of its archive (a finished unpacking has it whatever the order): the folder is removed, the box is unticked so the record names it, and a message says which (a silent run answers it by itself)', () => {
      for (const component of list.optional) {
        const block = blockOf(component.id);
        const folder = `$INSTDIR\\resources\\aim\\tools\\win32-x64\\${component.id}`;
        const check = block.indexOf(`\${ifNot} \${FileExists} "${folder}\\${archives[component.id].last}"`);
        assert.ok(check > block.indexOf('Delete "$PLUGINSDIR\\aim-tool.7z"'), `${component.id}: checked after the unpacking`);
        assert.deepEqual(block.slice(check + 1, check + 5), [`RMDir /r "${folder}"`, `SectionGetFlags \${AIM_SEC_${component.id.toUpperCase()}} $0`, 'IntOp $0 $0 & 0xFFFFFFFE', `SectionSetFlags \${AIM_SEC_${component.id.toUpperCase()}} $0`]);
        assert.match(block[check + 6], new RegExp(`^MessageBox MB_OK\\|MB_ICONEXCLAMATION "AIM could not unpack ${component.label}\\. Setup goes on without it, and AIM will show it as left out\\. Run the installer again to add it\\." /SD IDOK$`));
      }
      assert.ok(blockOf('hugin').some((l) => l.includes('\\share\\zz\\last.txt"')), 'a last file in a folder of the tool is named with its path');
    });

    it('is called before the record is written, so a tool that failed is in the record and the unticked ones are only removed after', () => {
      const flow = text.slice(text.indexOf('!macro aimInstallTools'));
      assert.ok(flow.indexOf('!macro aimWriteLeftOut') > 0);
      assert.equal(text.indexOf('!macro aimInstallTools') < text.indexOf('!macro aimWriteLeftOut'), true);
    });

    it('refuses a tool with no archive, or with no last file of it: the installer would carry no program for it, or could not tell it was unpacked', () => {
      const bare = installerComponents({ ...inputs, archives: {} });
      assert.throws(() => renderComponentsInclude(bare), /no archive .* for the tool 'ffmpeg'/);
      const noLast = installerComponents({ ...inputs, archives: { ...archives, restic: { file: archives.restic.file } } });
      assert.throws(() => renderComponentsInclude(noLast), /no archive .* for the tool 'restic'/);
    });

    it('escapes the archive\'s path as NSIS reads a string (a $ in a folder name)', () => {
      const odd = installerComponents({ ...inputs, archives: { ...archives, ffmpeg: { file: String.raw`C:\w$x\ffmpeg.7z`, last: 'a.txt' } } });
      assert.ok(renderComponentsInclude(odd).includes(String.raw`File /oname=$PLUGINSDIR\aim-tool.7z "C:\w$$x\ffmpeg.7z"`));
    });
  });

  it('escapes what NSIS reads in a string: $, the quote and a line break', () => {
    assert.equal(nsisString('a $b "c"\nd'), 'a $$b $\\"c$\\"$\\r$\\nd');
    assert.equal(nsisString('plain'), 'plain');
  });

  it('writes no line a second tool would need words for, and nothing but the comment, sections, defines and macros', () => {
    const odd = text.split('\n').filter((line) => line !== '' && !/^(?:#|!define |!macro|!insertmacro |!ifdef|!endif|!define \/math|Section|SectionEnd|SectionIn|\s|SectionSetSize)/.test(line));
    assert.deepEqual(odd, []);
  });
});

describe('the ExifTool version and the sizes, read from the server folder', () => {
  it('reads the version of the exiftool-vendored.exe package the server folder holds', () => {
    const dir = scratch();
    try {
      const folder = path.join(dir, 'worker', 'node_modules', 'exiftool-vendored.exe');
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: 'exiftool-vendored.exe', version: '13.59.3' }));
      assert.equal(exiftoolVersionOf(dir), '13.59.3');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a server folder with no such package, or one with another name or no version', () => {
    const dir = scratch();
    try {
      assert.throws(() => exiftoolVersionOf(dir), /exiftool-vendored\.exe/);
      const folder = path.join(dir, 'worker', 'node_modules', 'exiftool-vendored.exe');
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
      assert.throws(() => exiftoolVersionOf(dir), /exiftool-vendored\.exe/);
      writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: 'exiftool-vendored.exe' }));
      assert.throws(() => exiftoolVersionOf(dir), /no version/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('measures each tool\'s folder in kilobytes, rounded up, and leaves a tool whose folder is not there out', () => {
    const dir = scratch();
    try {
      const tools = path.join(dir, 'tools', KEY);
      mkdirSync(path.join(tools, 'ffmpeg', 'bin'), { recursive: true });
      writeFileSync(path.join(tools, 'ffmpeg', 'bin', 'ffmpeg.exe'), Buffer.alloc(1500));
      writeFileSync(path.join(tools, 'ffmpeg', '.aim-tool.json'), '{}');
      mkdirSync(path.join(tools, 'restic'), { recursive: true });
      writeFileSync(path.join(tools, 'restic', 'restic.exe'), Buffer.alloc(1024));
      assert.deepEqual(toolSizesKb(dir, KEY, ['ffmpeg', 'restic', 'rclone']), { ffmpeg: 2, restic: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the file the build writes', () => {
  it('is apps/desktop/build/installer-components.nsh, the name installer.nsh includes (scripts/desktop-config.test.mjs pins the include)', () => {
    assert.equal(INCLUDE_NAME, 'installer-components.nsh');
    assert.equal(path.relative(path.join(import.meta.dirname, '..'), COMPONENTS_FILE).replaceAll('\\', '/'), 'apps/desktop/build/installer-components.nsh');
  });

  it('is written from the manifest, the server folder\'s ExifTool and the folders\' sizes, with LF line ends, and is the same text on a second run', () => {
    const dir = scratch();
    try {
      const server = path.join(dir, 'server');
      const exiftool = path.join(server, 'worker', 'node_modules', 'exiftool-vendored.exe');
      mkdirSync(exiftool, { recursive: true });
      writeFileSync(path.join(exiftool, 'package.json'), JSON.stringify({ name: 'exiftool-vendored.exe', version: '13.59.3' }));
      for (const [name] of shipped) {
        mkdirSync(path.join(server, 'tools', KEY, name), { recursive: true });
        writeFileSync(path.join(server, 'tools', KEY, name, `${name}.exe`), Buffer.alloc(2048));
      }
      const file = path.join(dir, 'out', 'installer-components.nsh');
      const written = writeComponentsInclude({ file, manifest, serverDir: server, aimVersion: '1.19.18', electronVersion: ELECTRON_VERSION, archives });
      assert.equal(written, file);
      const body = readFileSync(file, 'utf8');
      assert.equal(body.includes('\r'), false);
      assert.ok(body.includes('Section "ExifTool" AIM_SEC_EXIFTOOL'));
      assert.ok(body.includes('SectionSetSize ${AIM_SEC_FFMPEG} 2'));
      writeComponentsInclude({ file, manifest, serverDir: server, aimVersion: '1.19.18', electronVersion: ELECTRON_VERSION, archives });
      assert.equal(readFileSync(file, 'utf8'), body);
      assert.throws(() => writeComponentsInclude({ file, manifest, serverDir: server, aimVersion: '1.19.18', electronVersion: ELECTRON_VERSION }), /no archive/, 'a build with no archives writes no include');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
