// What the Windows installer lists on its components page, made from the facts the build already holds: the tools manifest (scripts/tools-manifest.json: version, licence, who built
// each tool), the Electron pin (apps/desktop/packager-pins.mjs), the ExifTool package the server folder carries and the sizes of the tools' folders. Nothing on the page is typed a second
// time: `corepack pnpm build:desktop` writes apps/desktop/build/installer-components.nsh from this module before it runs the packager, and apps/desktop/build/installer.nsh includes that file.
// scripts/installer-components.test.mjs keeps the list equal to the manifest's `ships` tools of the platform, in the manifest's order.
//
// The page has three kinds of line. REQUIRED ones are shown ticked and greyed (AIM with Electron, AIM's own Node.js, ExifTool, which is a package inside AIM's worker, and the Microsoft
// Visual C++ Runtime 2015-2022 that the web's password module, Hugin and dnglab need). OPTIONAL ones are the manifest's shipped tools, ticked by default and removable: each one is its
// own archive (scripts/installer-tools.mjs makes them; the packager's archive of the app carries none of them), the installer unpacks the archive of each tool that is ticked, one line of
// the status text each, and never unpacks an unticked one; it then writes the record of what it left out (`left-out-at-install.txt`, beside the tools: the worker and the web read it,
// D151). The last line is the DESKTOP SHORTCUT, unticked on a first install (D171).
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PUBLISHER } from '../apps/desktop/electron-builder.config.mjs';
import { ELECTRON_VERSION } from '../apps/desktop/packager-pins.mjs';
import { loadManifest, nodeOf, platformKey, toolsOf } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/** The file the installer script includes, and the place the build writes it (git ignores it: it is made from the manifest on every build). */
export const INCLUDE_NAME = 'installer-components.nsh';
export const COMPONENTS_FILE = path.join(ROOT, 'apps', 'desktop', 'build', INCLUDE_NAME);

/** The key of the one platform the Windows installer is for. */
const WINDOWS_KEY = platformKey('win32', 'x64');

/**
 * What the page says about each optional tool that the manifest cannot say: its name as a person writes it, and what AIM uses it for (which is also what stops working without it). The
 * version, the licence and who built it come from the manifest. A shipped tool with no entry here makes the build stop (`installerComponents`): a tool must never appear on the page
 * without its explanation, nor an explanation stay for a tool that is gone (a test compares the keys).
 */
export const TOOL_WORDS = {
  ffmpeg: { name: 'ffmpeg', feature: 'video thumbnails and the video and timelapse transforms' },
  rclone: { name: 'rclone', feature: 'the rclone exporter and the rclone source (and restic repositories reached through rclone)' },
  restic: { name: 'restic', feature: 'the restic exporter' },
  dnglab: { name: 'dnglab', feature: 'the DNG transform' },
  hugin: { name: 'Hugin', feature: 'the HDR, focus-stack and panorama transforms' },
};

/**
 * What the page's boxes can hold, from the dialog the page is made of (the Modern UI's default, Contrib\UIs\modern.exe of the packager's NSIS, read from its dialog resource 104, components page).
 * The description is a static text of 78 x 84 dialog units in MS Shell Dlg 8 pt: 117 x 136 pixels at 96 dpi (a unit is 1.5 x 1.625 pixels), which is ten lines of 13 pixels and, in Microsoft
 * Sans Serif, about 20 characters a line; it does not scroll, so what does not fit is cut off. Measured with GDI (word-wrapped, 110 pixels wide to leave a margin): every description made here
 * is at most ten lines, and the cap is the length that holds (the longest one made today is under it). The tree is 98 units (147 pixels) wide, check box and indent included, and has no
 * horizontal scroll: a label is cut where it no longer fits, so a label is short and the version and the rest are in the description.
 */
export const MAX_DESCRIPTION_CHARS = 190;
export const MAX_LABEL_CHARS = 24;

/** The first line of the record the installer writes beside the tools (`left-out-at-install.txt`); every other line names one tool left out, by its manifest key. */
export const RECORD_COMMENT = "# Written by AIM's installer: the tools left out at install, one per line.";

/**
 * The one word each optional line carries on the page, by the manifest's key: `ffmpeg`, `rclone`, `restic`, `dnglab`, `Hugin`. The web's "run AIM's installer again and tick ..." names a tool with this word, so it is
 * exported here for a test there to pin; the version, the use, the licence and the builder are in the line's description.
 */
export const OPTIONAL_NAMES = Object.freeze(Object.fromEntries(Object.entries(TOOL_WORDS).map(([id, words]) => [id, words.name])));

/** What a required line ends with: the person is told why there is no box to untick. */
const REQUIRED_NOTE = 'Always installed.';

/** The last line of the page: the desktop shortcut (its id names its section, `AIM_SEC_DESKTOP`, which installer.nsh uses). */
export const SHORTCUT_LINE = Object.freeze({
  id: 'desktop',
  label: 'Desktop shortcut',
  description: 'A shortcut to AIM on your desktop. Without it, AIM is still in the Start menu. Untick it to remove the shortcut an earlier install made.',
});

/** The ellipsis of the status lines (the installer's script is compiled as Unicode, and the packager hands makensis `-INPUTCHARSET UTF8`). */
const ELLIPSIS = '…';

/** The one status line printed for a tool that is being unpacked: `Installing <the tool's word>…`. */
export const installingLine = (label) => `Installing ${label}${ELLIPSIS}`;

const text = (value, what) => {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`the installer's list needs ${what}`);
  return value;
};

/** NSIS's escapes for a double quote and for a carriage return with a line feed, as they are written in its strings. */
const NSIS_QUOTE = String.raw`$\"`;
const NSIS_CRLF = String.raw`$\r$\n`;

/** A string as NSIS reads it inside double quotes: `$` doubled, the quote and a line break written as NSIS's own escapes. */
export const nsisString = (value) => value.replaceAll('$', '$$$$').replaceAll('"', NSIS_QUOTE).replaceAll('\r', '').replaceAll('\n', NSIS_CRLF);

/** `Built by <name>` with the manifest's own words, and `(a third party)` when the build is not the project's. */
const builtBy = (who) => `Built by ${who.name}${who.thirdParty ? ' (a third party)' : ''}.`;

/**
 * The components of the installer's page, `{ key, required, optional, shortcut }`, each `{ id, label, description }` (the optional ones also `sizeKb` when `sizes` has it, and `archive` when
 * `archives` has it, with `last`, the last file the archive holds). `manifest` is the tools manifest, `key` the platform (Windows only: the Linux app has no installer), `aimVersion` the release, `electronVersion` the packager's Electron pin,
 * `exiftoolVersion` the version of the exiftool-vendored.exe package the server folder carries, `sizes` the kilobytes of each tool's folder, `archives` each tool's archive, `{ file, last }`
 * (scripts/installer-tools.mjs `makeToolArchives`). Throws when a fact is missing, and for a shipped tool it has no words for.
 */
export function installerComponents({ manifest, key = WINDOWS_KEY, aimVersion, electronVersion = ELECTRON_VERSION, exiftoolVersion, sizes = {}, archives = {}, publisher = PUBLISHER }) {
  if (!key.startsWith('win32-')) throw new Error(`the installer's list is made for Windows only: '${key}' is not a Windows key`);
  text(aimVersion, 'the AIM version');
  text(exiftoolVersion, 'the ExifTool version (the exiftool-vendored.exe package of the server folder)');
  const node = nodeOf(manifest, key);
  if (node === undefined) throw new Error(`the manifest has no Node entry for ${key}`);
  const tools = toolsOf(manifest, key);
  const shipped = Object.entries(tools).filter(([, tool]) => tool.ships !== false);
  const runtime = tools.hugin?.runtime;
  if (runtime === undefined) throw new Error(`the manifest's hugin entry for ${key} has no Visual C++ runtime entry (runtime)`);

  const required = [
    {
      id: 'aim',
      label: 'AIM',
      description: `AIM ${aimVersion}, the app itself (window, tray, server), with Electron ${electronVersion}. MIT licence; Chromium's parts carry others. Built by ${publisher} and the Electron project. ${REQUIRED_NOTE}`,
    },
    {
      id: 'node',
      label: 'Node.js',
      description: `Node.js ${node.version}, the program that runs AIM's server. ${node.licence} licence. ${builtBy(node.builtBy)} ${REQUIRED_NOTE}`,
    },
    {
      id: 'exiftool',
      label: 'ExifTool',
      description: `ExifTool ${exiftoolVersion} (exiftool-vendored.exe) reads and writes photo and video metadata. Artistic or GPL licence (as Perl). Built by Phil Harvey and Oliver Betz. ${REQUIRED_NOTE}`,
    },
    {
      id: 'vcruntime',
      label: 'Visual C++ Runtime',
      description: `${runtime.name} (Hugin ${tools.hugin.version}'s copy), needed by the web's password module, Hugin and dnglab. Microsoft's licence. Built by Microsoft. ${REQUIRED_NOTE}`,
    },
  ];

  const optional = shipped.map(([id, tool]) => {
    const words = TOOL_WORDS[id];
    if (words === undefined) throw new Error(`the installer's list has no words for the tool '${id}': add it to TOOL_WORDS in scripts/installer-components.mjs (what AIM uses it for, which is what stops working without it)`);
    const second = tool.provides.length === 2 ? ` with ${tool.provides[1]}` : '';
    return {
      id,
      label: words.name,
      description: `${words.name} ${tool.version}${second}. Used for ${words.feature}; without it these stop working. ${tool.licence} licence. ${builtBy(tool.builtBy)}`,
      ...(sizes[id] === undefined ? {} : { sizeKb: sizes[id] }),
      ...(archives[id] === undefined ? {} : { archive: archives[id].file, last: archives[id].last }),
    };
  });
  const shortcut = { ...SHORTCUT_LINE };
  for (const component of [...required, ...optional, shortcut]) {
    if (component.label.length > MAX_LABEL_CHARS) throw new Error(`the label of '${component.id}' is ${component.label.length} characters, over the tree's ${MAX_LABEL_CHARS}`);
    if (component.description.length > MAX_DESCRIPTION_CHARS) throw new Error(`the description of '${component.id}' is ${component.description.length} characters, over the box's ${MAX_DESCRIPTION_CHARS}: shorten the wording (the page cannot scroll and would cut the licence and the builder)`);
  }
  return { key, required, optional, shortcut };
}

/** The NSIS name of a component's section, which the installer script and its generated macros use. */
const sectionName = (id) => `AIM_SEC_${id.toUpperCase()}`;

/** The folder of a tool inside the installed program, as NSIS writes it (the platform's key, then the tool). */
const toolFolder = (key, id) => `$INSTDIR\\resources\\aim\\tools\\${key}\\${id}`;

/** The name the archive of the tool being unpacked has inside the installer's temp folder (`$PLUGINSDIR`), and what NSIS's `Pop` must find when the unpacking pushed nothing. */
const ARCHIVE_TEMP = 'aim-tool.7z';
const NOTHING_PUSHED = 'aim-nothing-pushed';

/**
 * What the installer does for one optional tool that is ticked: says it on the status text, carries its archive (`File`, uncompressed again: the archive is compressed already, as the packager does for
 * its own), unpacks it into the tool's folder with the plugin the packager unpacks the app with, deletes the archive and checks that the last file the archive lists is there (scripts/installer-tools.mjs
 * says why that one: a finished unpacking always has it, a stopped one has not). A tool that did not unpack is removed again, said in a message (a silent run answers it by itself) and unticked, so the record names it.
 */
function installTool(key, component) {
  const flag = sectionName(component.id);
  const folder = toolFolder(key, component.id);
  const archive = `$PLUGINSDIR\\${ARCHIVE_TEMP}`;
  const failed = `AIM could not unpack ${component.label}. Setup goes on without it, and AIM will show it as left out. Run the installer again to add it.`;
  return [
    `  SectionGetFlags \${${flag}} $0`,
    '  IntOp $0 $0 & 1',
    '  ${if} $0 == 1',
    '    SetDetailsPrint textonly',
    `    DetailPrint "${nsisString(installingLine(component.label))}"`,
    '    SetDetailsPrint lastused',
    '    !ifdef COMPRESS',
    '      SetCompress off',
    '    !endif',
    `    File /oname=${archive} "${nsisString(component.archive)}"`,
    '    !ifdef COMPRESS',
    '      SetCompress "${COMPRESS}"',
    '    !endif',
    `    RMDir /r "${folder}"`,
    `    SetOutPath "${folder}"`,
    `    Push "${NOTHING_PUSHED}"`,
    `    Nsis7z::Extract "${archive}"`,
    '    Pop $1',
    `    \${if} $1 != "${NOTHING_PUSHED}"`,
    '      Pop $1',
    '    ${endif}',
    `    Delete "${archive}"`,
    '    SetOutPath "$INSTDIR"',
    `    \${ifNot} \${FileExists} "${folder}\\${nsisString(component.last)}"`,
    `      RMDir /r "${folder}"`,
    `      SectionGetFlags \${${flag}} $0`,
    '      IntOp $0 $0 & 0xFFFFFFFE',
    `      SectionSetFlags \${${flag}} $0`,
    `      DetailPrint "AIM could not unpack ${component.id}: it is left out."`,
    `      MessageBox MB_OK|MB_ICONEXCLAMATION "${nsisString(failed)}" /SD IDOK`,
    ...(component.sizeKb === undefined ? [] : ['    ${else}', `      IntOp $R8 $R8 + ${component.sizeKb}`]),
    '    ${endif}',
    '  ${endif}',
  ];
}

/**
 * The text of apps/desktop/build/installer-components.nsh for `components`: one empty section per component (the required ones read-only, the desktop shortcut's unticked), the number of them,
 * and the macros installer.nsh inserts: the descriptions for the page's box, the unticking of a tool the record names, the unpacking of the ticked tools, the writing of the record with the removal
 * of an unticked tool's old folder, and the sizes. Every optional component must carry its archive (`archive`): a tool without one would be silently absent. Line ends are LF; the same input
 * gives the same text.
 */
export function renderComponentsInclude({ key, required, optional, shortcut = SHORTCUT_LINE }) {
  const all = [...required, ...optional, shortcut];
  for (const component of optional) {
    if (typeof component.archive !== 'string' || component.archive === '' || typeof component.last !== 'string' || component.last === '') throw new Error(`the installer's list has no archive (or no last file of it) for the tool '${component.id}': the installer would carry no program for it, or could not tell it was unpacked (scripts/installer-tools.mjs makes the archives)`);
  }
  const lines = [
    '# Generated by scripts/installer-components.mjs from the tools manifest, the Electron pin and the ExifTool package (corepack pnpm build:desktop writes it). Do not edit: it is not committed.',
    '# apps/desktop/build/installer.nsh includes it. Sections 0 to ' + String(all.length - 1) + ' are the page\'s lines; the packager\'s own section (the files) comes after them and is hidden by installer.nsh.',
    `!define AIM_SECTION_COUNT ${all.length}`,
    '# The record of the tools left out, relative to the install folder (installer.nsh reads it on an upgrade; the worker and the web read it in the app).',
    `!define AIM_RECORD_PATH "resources\\aim\\tools\\${key}\\left-out-at-install.txt"`,
    '',
  ];
  for (const component of required) lines.push(`Section "${nsisString(component.label)}" ${sectionName(component.id)}`, '  SectionIn RO', 'SectionEnd', '');
  for (const component of optional) lines.push(`Section "${nsisString(component.label)}" ${sectionName(component.id)}`, 'SectionEnd', '');
  // the desktop shortcut starts unticked (`/o`): installer.nsh ticks it on an upgrade whose shortcut is there
  lines.push(`Section /o "${nsisString(shortcut.label)}" ${sectionName(shortcut.id)}`, 'SectionEnd', '');

  lines.push('!macro aimComponentDescriptions', '  !insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN');
  for (const component of all) lines.push(`    !insertmacro MUI_DESCRIPTION_TEXT \${${sectionName(component.id)}} "${nsisString(component.description)}"`);
  lines.push('  !insertmacro MUI_FUNCTION_DESCRIPTION_END', '!macroend', '');

  // $1 holds one line of the record, without its line end; a tool named there starts unticked.
  const unselect = optional.flatMap((component) => [
    `  \${if} $1 == "${component.id}"`,
    `    SectionGetFlags \${${sectionName(component.id)}} $2`,
    '    IntOp $2 $2 & 0xFFFFFFFE',
    `    SectionSetFlags \${${sectionName(component.id)}} $2`,
    '  ${endif}',
  ]);
  lines.push('!macro aimUnselectLeftOut', ...unselect, '!macroend', '');

  // Inside the install section, after the files: each ticked tool is unpacked (one status line each), and the Apps list's EstimatedSize, which the packager measured over the files it installs
  // (the tools are not among them), gains what was unpacked. $R8 counts the kilobytes unpacked.
  const estimate = optional.some((component) => component.sizeKb !== undefined)
    ? [
        '  ${if} $R8 > 0',
        '    ClearErrors',
        '    ReadRegDWORD $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" EstimatedSize',
        '    ${ifNot} ${Errors}',
        '      IntOp $0 $0 + $R8',
        '      WriteRegDWORD SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" EstimatedSize $0',
        '    ${endif}',
        '  ${endif}',
      ]
    : [];
  lines.push('!macro aimInstallTools', '  StrCpy $R8 0', ...optional.flatMap((component) => installTool(key, component)), ...estimate, '!macroend', '');

  // Then the record: the unticked tools (those the person left out and those that did not unpack) are listed (one per line after the comment line, every line ended CRLF) and the file is
  // opened, written and closed. Only when that worked is the old folder of each unticked tool removed (an install over an older one may have it; a tool is never removed without its record).
  // When the record cannot be written nothing is removed: the person is told (a silent run answers the message by itself).
  const list = optional.flatMap((component) => [
    `  SectionGetFlags \${${sectionName(component.id)}} $0`,
    '  IntOp $0 $0 & 1',
    '  ${if} $0 == 0',
    `    StrCpy $R9 "$R9${component.id}${NSIS_CRLF}"`,
    '  ${endif}',
  ]);
  const remove = optional.flatMap((component) => [
    `    SectionGetFlags \${${sectionName(component.id)}} $0`,
    '    IntOp $0 $0 & 1',
    '    ${if} $0 == 0',
    `      RMDir /r "${toolFolder(key, component.id)}"`,
    `      \${if} \${FileExists} "${toolFolder(key, component.id)}\\*.*"`,
    `        DetailPrint "AIM could not remove ${component.id} fully: a file of it is still in use. The record stands."`,
    '      ${endif}',
    '    ${endif}',
  ]);
  lines.push(
    '!macro aimWriteLeftOut',
    '  StrCpy $R9 ""',
    ...list,
    `  CreateDirectory "$INSTDIR\\resources\\aim\\tools\\${key}"`,
    '  ClearErrors',
    String.raw`  FileOpen $0 "$INSTDIR\${AIM_RECORD_PATH}" w`,
    `  FileWrite $0 "${RECORD_COMMENT}${NSIS_CRLF}"`,
    '  FileWrite $0 $R9',
    '  FileClose $0',
    '  ${if} ${Errors}',
    String.raw`    Delete "$INSTDIR\${AIM_RECORD_PATH}"`,
    '    DetailPrint "AIM could not write the record of the tools left out: no tool was removed."',
    '    MessageBox MB_OK|MB_ICONEXCLAMATION "AIM could not write the record of the tools you left out. AIM will show them as missing instead of left out, and a tool from an earlier install is not removed. Run the installer again to fix it." /SD IDOK',
    '  ${else}',
    ...remove,
    '  ${endif}',
    '!macroend',
    '',
  );

  // The page's "space required" follows the boxes: each tool's section carries its folder's size and the packager's section (the files) what the packager measured, which leaves the tools out.
  const sized = optional.filter((component) => component.sizeKb !== undefined);
  const sizes =
    sized.length === 0
      ? []
      : ['  !ifdef APP_64_UNPACKED_SIZE', ...sized.map((component) => `    SectionSetSize \${${sectionName(component.id)}} ${component.sizeKb}`), '    SectionSetSize ${AIM_SECTION_COUNT} ${APP_64_UNPACKED_SIZE}', '  !endif'];
  lines.push('!macro aimSectionSizes', ...sizes, '!macroend', '');
  return lines.join('\n');
}

/** The version of the exiftool-vendored.exe package the server folder carries (`<server>/worker/node_modules/exiftool-vendored.exe`), which is the ExifTool the app ships. */
export function exiftoolVersionOf(serverDir) {
  const file = path.join(serverDir, 'worker', 'node_modules', 'exiftool-vendored.exe', 'package.json');
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`the server folder has no readable exiftool-vendored.exe package (${file}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (parsed.name !== 'exiftool-vendored.exe') throw new Error(`${file} is not the exiftool-vendored.exe package`);
  return text(parsed.version, `the version of the exiftool-vendored.exe package (${file} has no version)`);
}

/** The bytes of every file under `folder`. */
function bytesIn(folder) {
  let sum = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    sum += entry.isDirectory() ? bytesIn(file) : statSync(file).size;
  }
  return sum;
}

/** The kilobytes (rounded up) of each of `names` under `<serverDir>/tools/<key>/<name>`; a tool whose folder is not there is left out of the answer. */
export function toolSizesKb(serverDir, key, names) {
  const sizes = {};
  for (const name of names) {
    const folder = path.join(serverDir, 'tools', key, name);
    try {
      sizes[name] = Math.ceil(bytesIn(folder) / 1024);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return sizes;
}

/**
 * Writes the include for the server folder `serverDir` and returns its path. The ExifTool version and the tools' sizes are read from the folder, the rest from the manifest and the
 * arguments; `archives` names the archive of each shipped tool (scripts/installer-tools.mjs). The build calls this before the packager; a manifest tool with no words, or with no archive, stops it here.
 */
export function writeComponentsInclude({ file = COMPONENTS_FILE, manifest = loadManifest(), key = WINDOWS_KEY, serverDir, aimVersion, electronVersion = ELECTRON_VERSION, archives }) {
  const shipped = Object.entries(toolsOf(manifest, key)).filter(([, tool]) => tool.ships !== false).map(([name]) => name);
  const components = installerComponents({ manifest, key, aimVersion, electronVersion, exiftoolVersion: exiftoolVersionOf(serverDir), sizes: toolSizesKb(serverDir, key, shipped), archives });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderComponentsInclude(components));
  return file;
}
