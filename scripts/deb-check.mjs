#!/usr/bin/env node
// scripts/deb-check.mjs — reads a BUILT Debian package back and holds it against what AIM says it is (design 6.10, Task 231): `build:desktop --target=linux` made it, this proves what
// is in it. It runs in the build container of `corepack pnpm preflight:deb` (scripts/preflight-deb.mjs), where `dpkg-deb` is, and prints one line per requirement and a verdict:
//
//   node scripts/deb-check.mjs --deb=dist/desktop/aim_<version>_amd64.deb --unpacked=dist/desktop/linux-unpacked [--arch=x64] [--version=<version>]
//
// The logic is pure and is tested on every machine with recorded outputs of `dpkg-deb` (scripts/deb-check.test.mjs); only `readDeb`, the reading, starts programs: `dpkg-deb -f` (the control
// fields), `-c` (the contents), `-e` (the control scripts) and `--fsys-tarfile` piped to `tar -xO` (one file of the package), by absolute path, no shell but the one pipe.
// What it requires (each is a line of its output):
//   the control file     Package, Version (the release's EXACTLY: a build number is never a suffix), Architecture, Section, Maintainer and Vendor (a name, no address), Homepage, License, Depends (the
//                        configuration's list, with its alternatives kept as alternatives) and Recommends (the packager's default, then gphoto2, in that order)
//   the control scripts  preinst and prerm are byte for byte the two shipped scripts, and executable; postinst and postrm are the packager's own templates after its own substitution (so that an upgrade
//                        of the packager that changes them is seen), and hold its three steps: the /usr/bin link, the chrome-sandbox mode rule, the AppArmor profile
//   the entries          every one owned by root:root, none set-uid or set-gid, none writable by group or others; the menu entry and the icons at the paths the configuration says, the entry's content field by
//                        field; the AppArmor profile equal to its template
//   the links            every link of the package is inside a bundled tool's folder and has the same relative text as in the build folder, and no link is elsewhere
//   the layout           every file of the Linux app's required list (REQUIRED_FILES_LINUX) under the install folder, and the programs executable
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { LINUX_ICON_SIZES } from './app-icons.mjs';
import { REQUIRED_FILES_LINUX, artifactNames } from './build-desktop.mjs';
import { findLinks } from './build-app.mjs';
import { nodeProgramOf, platformKey } from './tools-manifest.mjs';
import {
  BEFORE_INSTALL_SCRIPT, BEFORE_REMOVE_SCRIPT, DEB_DEPENDS, DEB_RECOMMENDS, DESKTOP_CATEGORIES, DESKTOP_NAME, INSTALL_FOLDER, INSTALL_PROGRAM, LINUX_EXECUTABLE, PACKAGE_HOMEPAGE, PACKAGE_LICENSE,
  PACKAGE_MAINTAINER, PACKAGE_NAME, PACKAGE_SECTION, PRODUCT_NAME, releaseVersion,
} from '../apps/desktop/electron-builder.config.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');

/** The .deb architecture name of each machine architecture. */
const DEB_ARCH = { x64: 'amd64', arm64: 'arm64' };
/** The folder the package's entries have inside the install folder, as `dpkg-deb -c` writes names (`./opt/AIM`). */
const INSTALL_PREFIX = `.${INSTALL_FOLDER}/`;
/** The menu entry's path and the icons' folder, as the packager lays them out (`/usr/share/applications/<desktop name>.desktop`, `/usr/share/icons/hicolor/<n>x<n>/apps/<program>.png`). */
export const MENU_ENTRY_PATH = `./usr/share/applications/${DESKTOP_NAME}`;
export const iconPath = (size) => `./usr/share/icons/hicolor/${size}x${size}/apps/${LINUX_EXECUTABLE}.png`;
/** Where the packager puts the AppArmor profile it installs on a system that has AppArmor (it is copied into `resources` before the package is made). */
export const APPARMOR_PROFILE_PATH = `${INSTALL_PREFIX}resources/apparmor-profile`;
/** The control scripts, in the order they are read. */
const SCRIPT_NAMES = ['preinst', 'prerm', 'postinst', 'postrm'];

// ── Parsing what `dpkg-deb` prints ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The fields of a control file (`dpkg-deb -f`), name to value; a continuation line (it starts with a blank) is joined to its field by a newline. */
export function parseControl(text) {
  const fields = new Map();
  let last;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    if (/^\s/.test(line) && last !== undefined) {
      fields.set(last, `${fields.get(last)}\n${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    last = line.slice(0, colon);
    fields.set(last, line.slice(colon + 1).trim());
  }
  return fields;
}

/** The first five words of a listing line (mode, owner/group, size, date, time) and what follows them (the name, and for a link its target), or undefined for a line that is not an entry. */
function splitListingLine(line) {
  const words = [];
  let at = 0;
  while (words.length < 5) {
    while (line[at] === ' ') at += 1;
    const end = line.indexOf(' ', at);
    if (end === -1) return undefined;
    words.push(line.slice(at, end));
    at = end;
  }
  return { words, rest: line.slice(at + 1) };
}

/**
 * The entries of `dpkg-deb -c`, `[{ type, perm, owner, group, size, name, target }]`: `type` is the first character of the mode column (`-` file, `d` folder, `l` symbolic link, `h` hard link),
 * `perm` the nine permission characters (an `s` is set-uid or set-gid, a `t` the sticky bit), `target` what a link points to (its text as stored). A line that is not an entry is skipped.
 */
export function parseListing(text) {
  const entries = [];
  for (const line of text.split('\n')) {
    const split = splitListingLine(line);
    if (split === undefined) continue;
    const [mode, who, size, day, time] = split.words;
    const [owner, group, ...more] = who.split('/');
    if (mode.length !== 10 || !'-dlhcbp'.includes(mode[0]) || more.length > 0 || group === undefined || !/^\d+$/.test(size) || !/^\d{4}-\d\d-\d\d$/.test(day) || !/^\d\d:\d\d$/.test(time)) continue;
    const linkMark = mode[0] === 'h' ? ' link to ' : ' -> ';
    const cut = mode[0] === 'l' || mode[0] === 'h' ? split.rest.indexOf(linkMark) : -1;
    entries.push({ type: mode[0], perm: mode.slice(1), owner, group, size: Number(size), name: cut === -1 ? split.rest : split.rest.slice(0, cut), target: cut === -1 ? undefined : split.rest.slice(cut + linkMark.length) });
  }
  return entries;
}

/** A desktop entry's `key=value` lines under `[Desktop Entry]`, key to value; `undefined` for a text that has no such group. */
export function parseDesktopEntry(text) {
  if (text === undefined) return undefined;
  const fields = new Map();
  let inGroup = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('[')) inGroup = line.trim() === '[Desktop Entry]';
    else if (inGroup && line.includes('=')) fields.set(line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1));
  }
  return inGroup || fields.size > 0 ? fields : undefined;
}

// ── The packager's templates ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The packager's escape of a value inside a bash single-quoted string (`FpmTarget.js`: the one character that can end the quotes). */
export const bashSingleQuoteEscape = (value) => value.replace(/'/g, String.raw`'\''`);

/**
 * The packager's own substitution of a template's macros (`writeConfigFile` of `FpmTarget.js`): `${name}` and the deprecated `<%=name%>` become the option's value; a macro with no value is an error
 * that says so (the packager throws "Macro X is not defined"): a template that gains one is seen here.
 */
export function substituteTemplate(text, options) {
  const value = (name) => {
    if (!Object.hasOwn(options, name)) throw new Error(`the packager's template uses the macro ${name}, which this check has no value for`);
    return options[name];
  };
  return text.replace(/\${([a-zA-Z]+)}/g, (_match, name) => value(name)).replace(/<%=([a-zA-Z]+)%>/g, (_match, name) => value(name));
}

/** The macro values of the shell templates (single quotes escaped) and of the AppArmor template (as they are), as `FpmTarget.js` makes them. */
export const templateOptions = () => ({
  bash: { executable: bashSingleQuoteEscape(LINUX_EXECUTABLE), sanitizedProductName: bashSingleQuoteEscape(PRODUCT_NAME), productFilename: PRODUCT_NAME },
  appArmor: { executable: LINUX_EXECUTABLE, sanitizedProductName: PRODUCT_NAME, productFilename: PRODUCT_NAME },
});

/** The installed packager's three Linux templates, read from its own package (`templates/linux`), as text. */
export function packagerTemplates(app = APP, read = (file) => readFileSync(file, 'utf8')) {
  const fromApp = createRequire(path.join(app, 'package.json'));
  const fromBuilder = createRequire(fromApp.resolve('electron-builder/package.json'));
  const dir = path.join(path.dirname(fromBuilder.resolve('app-builder-lib/package.json')), 'templates', 'linux');
  return { afterInstall: read(path.join(dir, 'after-install.tpl')), afterRemove: read(path.join(dir, 'after-remove.tpl')), appArmor: read(path.join(dir, 'apparmor-profile.tpl')) };
}

/** What the packager's three steps are in the substituted post-install script, as the pieces of text the script must hold (derived from the configuration's names, not from the template's wording). */
export const postinstSteps = () => [
  { name: 'the /usr/bin link (update-alternatives, with the plain link as its fallback)', needles: [`update-alternatives --install '/usr/bin/${LINUX_EXECUTABLE}' '${LINUX_EXECUTABLE}' '${INSTALL_PROGRAM}' 100`, `ln -sf '${INSTALL_PROGRAM}' '/usr/bin/${LINUX_EXECUTABLE}'`] },
  { name: "Chromium's sandbox mode rule (set-uid 4755 where user namespaces are not usable, 0755 where they are)", needles: [`chmod 4755 '${INSTALL_FOLDER}/chrome-sandbox'`, `chmod 0755 '${INSTALL_FOLDER}/chrome-sandbox'`, 'unshare --user true'] },
  { name: 'the AppArmor profile (copied to /etc/apparmor.d and loaded where AppArmor runs)', needles: [`APPARMOR_PROFILE_SOURCE='${INSTALL_FOLDER}/resources/apparmor-profile'`, `APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${LINUX_EXECUTABLE}'`, 'apparmor_parser'] },
];

// ── What is expected ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A template after the packager's substitution: `{ text }`, or `{ error }` (the sentence) when it has a macro this check has no value for. */
function substituted(name, text, values) {
  try {
    return { text: substituteTemplate(text, values) };
  } catch (error) {
    return { error: `${name}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * What a built package must be, from the configuration's own exports and the files of this tree: `version` (the release's), `arch`, the shipped scripts' bytes, the packager's substituted templates
 * and the list of required files. `read` is the test seam for a file's bytes.
 */
export function expectations({ root = ROOT, app = APP, arch = 'x64', version = releaseVersion(root), read = (file) => readFileSync(file) } = {}) {
  const templates = packagerTemplates(app, (file) => read(file).toString('utf8'));
  const options = templateOptions();
  return {
    version,
    arch: DEB_ARCH[arch],
    keyOfTools: platformKey('linux', arch),
    shipped: { preinst: read(BEFORE_INSTALL_SCRIPT), prerm: read(BEFORE_REMOVE_SCRIPT) },
    templates: {
      postinst: substituted('after-install.tpl', templates.afterInstall, options.bash),
      postrm: substituted('after-remove.tpl', templates.afterRemove, options.bash),
      appArmor: substituted('apparmor-profile.tpl', templates.appArmor, options.appArmor),
    },
    required: REQUIRED_FILES_LINUX,
    fileName: artifactNames(version, arch, 'linux').deb,
  };
}

// ── The requirements ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const MAX_SHOWN = 6;

/**
 * `{ text, ok, detail }`: one requirement and what it found (the first few problems are said). A requirement over every entry of the package (`findings`: the name its list is kept under) also carries
 * all of its problems, which `attachFindings` writes to a file when there are any: a line of six cannot show a hundred files of a tool's tree.
 */
function result(text, problems, findings) {
  const more = problems.length > MAX_SHOWN ? `; and ${problems.length - MAX_SHOWN} more` : '';
  const kept = findings !== undefined && problems.length > 0 ? { findings: { name: findings, problems } } : {};
  return { text, ok: problems.length === 0, detail: problems.slice(0, MAX_SHOWN).join('; ') + more, ...kept };
}

/**
 * The results with the whole list of every requirement that kept one written to `<scratch>/findings-<name>.txt` (one problem per line; `write(file, text)` is the seam) and the line's detail ending with how many
 * there are and where. The stage prints the first lines of those files after the read-back's own output.
 */
export function attachFindings(results, { scratch, write = writeFileSync }) {
  return results.map((one) => {
    if (one.findings === undefined) return one;
    const file = path.join(scratch, `findings-${one.findings.name}.txt`);
    write(file, `${one.findings.problems.join('\n')}\n`);
    return { ...one, detail: `${one.detail}; all ${one.findings.problems.length} are listed in ${file}` };
  });
}

const NAME_HAS_ADDRESS = /[<>@]/;
const byText = (a, b) => a.localeCompare(b, 'en');

/** The problems of a field that must be exactly `wanted`. */
function fieldProblems(control, name, wanted) {
  const got = control.get(name);
  if (got === undefined) return [`${name} is missing`];
  return got === wanted ? [] : [`${name} is "${got}"`];
}

/** The problems of Recommends: the configuration's list, read as a list (split on commas, trimmed) and compared in order, so how the joiner spaces it does not matter. */
function recommendsProblems(control) {
  const got = control.get('Recommends');
  if (got === undefined) return ['Recommends is missing'];
  const have = got.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  return JSON.stringify(have) === JSON.stringify(DEB_RECOMMENDS) ? [] : [`Recommends is "${got}"`];
}

/** The problems of Maintainer or Vendor: the person's name, with no address. */
function personProblems(control, name) {
  const got = control.get(name);
  if (got === undefined) return [`${name} is missing`];
  return got === PACKAGE_MAINTAINER && !NAME_HAS_ADDRESS.test(got) ? [] : [`${name} is "${got}", not the name "${PACKAGE_MAINTAINER}" with no address`];
}

/** An entry of a Depends line, normalised: one blank each side of a bar. */
const dependency = (entry) => entry.split('|').map((part) => part.trim()).join(' | ');

/** The problems of Depends: the configuration's entries, each with its alternatives, in any order. */
function dependsProblems(control) {
  const got = control.get('Depends');
  if (got === undefined) return ['Depends is missing'];
  const have = got.split(',').map((entry) => dependency(entry)).filter((entry) => entry !== '').sort(byText);
  const wanted = DEB_DEPENDS.map((entry) => dependency(entry)).sort(byText);
  return JSON.stringify(have) === JSON.stringify(wanted) ? [] : [`Depends is "${got}"; the configuration's list is "${DEB_DEPENDS.join(', ')}"`];
}

/** The control file's requirements, one line each. */
function controlRequirements(control, expected) {
  return [
    result(`control Package is ${PACKAGE_NAME}`, fieldProblems(control, 'Package', PACKAGE_NAME)),
    result(`control Version is exactly the release's (${expected.version}), with no build-number suffix`, fieldProblems(control, 'Version', expected.version)),
    result(`control Architecture is ${expected.arch}`, fieldProblems(control, 'Architecture', expected.arch)),
    result(`control Section is ${PACKAGE_SECTION}`, fieldProblems(control, 'Section', PACKAGE_SECTION)),
    result(`control Maintainer is the name ${PACKAGE_MAINTAINER}, with no address`, personProblems(control, 'Maintainer')),
    result(`control Vendor is the name ${PACKAGE_MAINTAINER}, with no address`, personProblems(control, 'Vendor')),
    result(`control Homepage is ${PACKAGE_HOMEPAGE}`, fieldProblems(control, 'Homepage', PACKAGE_HOMEPAGE)),
    result(`control License is ${PACKAGE_LICENSE}`, fieldProblems(control, 'License', PACKAGE_LICENSE)),
    result("control Depends is the configuration's list, its alternatives kept as alternatives (a | b)", dependsProblems(control)),
    result(`control Recommends is the packager's default and then gphoto2 (${DEB_RECOMMENDS.join(', ')}), in that order`, recommendsProblems(control)),
  ];
}

/** Whether `bytes` and `wanted` are the same bytes. */
const sameBytes = (bytes, wanted) => bytes !== undefined && Buffer.compare(bytes, wanted) === 0;

/** The problems of a shipped script: it is in the package, byte for byte. */
function shippedProblems(scripts, expected, name) {
  const got = scripts[name];
  if (got === undefined) return [`no ${name} in the package`];
  return sameBytes(got.bytes, expected.shipped[name]) ? [] : [`${name} differs from the shipped file (${got.bytes.length} bytes, expected ${expected.shipped[name].length})`];
}

/** The problems of a script the packager writes: it is in the package and is its template after the substitution. */
function templatedProblems(scripts, expected, name) {
  const template = expected.templates[name];
  if (template.error !== undefined) return [template.error];
  const got = scripts[name];
  if (got === undefined) return [`no ${name} in the package`];
  const text = got.bytes.toString('utf8');
  return text === template.text ? [] : [`${name} differs from the packager's template after its own substitution (${got.bytes.length} bytes, expected ${Buffer.byteLength(template.text)})`];
}

/** The requirements of the four control scripts. */
function scriptRequirements(scripts, expected) {
  const post = scripts.postinst?.bytes.toString('utf8') ?? '';
  const steps = postinstSteps().map((step) => result(`postinst holds ${step.name}`, step.needles.filter((needle) => !post.includes(needle)).map((needle) => `no "${needle}"`)));
  const notExecutable = SCRIPT_NAMES.filter((name) => scripts[name] === undefined || (scripts[name].mode & 0o111) !== 0o111).map((name) => `${name} is not executable`);
  return [
    result('preinst is byte for byte the shipped apps/desktop/build/linux/aim-preinst.sh', shippedProblems(scripts, expected, 'preinst')),
    result('prerm is byte for byte the shipped apps/desktop/build/linux/aim-prerm.sh', shippedProblems(scripts, expected, 'prerm')),
    result("postinst is the packager's own after-install template after its substitution", templatedProblems(scripts, expected, 'postinst')),
    result("postrm is the packager's own after-remove template after its substitution", templatedProblems(scripts, expected, 'postrm')),
    ...steps,
    result('the four control scripts are executable', notExecutable),
  ];
}

const isPlain = (entry) => entry.type !== 'l';
/** The mode as `ls` writes it, for a sentence. */
const modeOf = (entry) => entry.type + entry.perm;

/** Root, by its name or by its number: a data archive written with numeric ids (`--numeric-owner`) lists `0/0`, one written with names `root/root`, and `dpkg-deb -c` prints what the archive holds. Nothing else is root. */
const isRoot = (who) => who === 'root' || who === '0';

/** The form the owners and groups of `entries` were listed in, for the requirement's line: by name, by number, or both. */
function listedForm(entries) {
  const all = entries.flatMap((entry) => [entry.owner, entry.group]);
  const names = all.some((who) => who === 'root');
  const numbers = all.some((who) => who === '0');
  if (names && numbers) return 'listed by name and by number: root/root and 0/0';
  return numbers ? 'listed by number: 0/0' : 'listed by name: root/root';
}

/** The ownership and mode requirements over every entry of the package. */
function entryRequirements(entries) {
  const notRoot = entries.filter((entry) => !isRoot(entry.owner) || !isRoot(entry.group)).map((entry) => `${entry.name} is ${entry.owner}/${entry.group}`);
  const setid = entries.filter((entry) => isPlain(entry) && (/[sS]/.test(entry.perm[2]) || /[sS]/.test(entry.perm[5]))).map((entry) => `${entry.name} is ${modeOf(entry)}`);
  const writable = entries.filter((entry) => isPlain(entry) && (entry.perm[4] === 'w' || entry.perm[7] === 'w')).map((entry) => `${entry.name} is ${modeOf(entry)}`);
  return [
    result(`every one of the ${entries.length} entries is owned by root:root (${listedForm(entries)})`, notRoot, 'owners'),
    result('no entry is set-uid or set-gid (the sandbox helper becomes set-uid in the post-install script, where the system needs it)', setid, 'set-id'),
    result('no entry is writable by its group or by others', writable, 'writable'),
  ];
}

/** The menu entry's fields, as the configuration says them. */
const MENU_FIELDS = new Map([
  ['Name', PRODUCT_NAME],
  ['Exec', `${INSTALL_PROGRAM} %U`],
  ['Terminal', 'false'],
  ['Type', 'Application'],
  ['Icon', LINUX_EXECUTABLE],
  ['StartupWMClass', DESKTOP_NAME.replace(/\.desktop$/, '')],
  ['Categories', `${DESKTOP_CATEGORIES};`],
]);

/** A value for a sentence: in quotes, or "missing". */
const shown = (value) => (value === undefined ? 'missing' : '"' + value + '"');

/** The problems of the menu entry's content: each field is what the configuration says, and no field is there that no one asked for (a Comment is the packager's own, from the description). */
function menuFieldProblems(entry) {
  if (entry === undefined) return ['the entry has no [Desktop Entry] group (or could not be read)'];
  const problems = [];
  for (const [key, value] of MENU_FIELDS) {
    if (entry.get(key) !== value) problems.push(`${key} is ${shown(entry.get(key))}, expected "${value}"`);
  }
  for (const key of entry.keys()) if (!MENU_FIELDS.has(key) && key !== 'Comment') problems.push(`${key} is a field no one asked for`);
  return problems;
}

/** The menu entry's and the icons' requirements. */
function menuRequirements(entries, files) {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const isFile = (name) => byName.get(name)?.type === '-';
  const entry = parseDesktopEntry(files.get(MENU_ENTRY_PATH)?.toString('utf8'));
  const missingIcons = LINUX_ICON_SIZES.filter((size) => !isFile(iconPath(size))).map((size) => `${iconPath(size).slice(1)} is missing`);
  return [
    result(`the menu entry is at ${MENU_ENTRY_PATH.slice(1)}, a plain file`, isFile(MENU_ENTRY_PATH) ? [] : [`${MENU_ENTRY_PATH.slice(1)} is not a plain file of the package`]),
    result('the menu entry holds, field by field: Name, Exec, Terminal, Type, Icon, StartupWMClass, Categories (and the packager\'s Comment)', menuFieldProblems(entry)),
    result(`the icons are at /usr/share/icons/hicolor/<n>x<n>/apps/${LINUX_EXECUTABLE}.png for ${LINUX_ICON_SIZES.join(', ')}`, missingIcons),
  ];
}

/** The AppArmor profile's requirement: the file the post-install script copies is the packager's template after its substitution. */
function appArmorRequirement(files, expected) {
  const profile = files.get(APPARMOR_PROFILE_PATH);
  const template = expected.templates.appArmor;
  const name = APPARMOR_PROFILE_PATH.slice(1);
  let problems = [];
  if (template.error !== undefined) problems = [template.error];
  else if (profile === undefined) problems = [`${name} is not in the package`];
  else if (profile.toString('utf8') !== template.text) problems = [`${name} differs from the packager's template after its substitution`];
  return result(`${name} is the packager's profile template after its substitution`, problems);
}

/** The path of a package entry below the install folder (`resources/aim/...`), or undefined for an entry elsewhere. */
const insideInstall = (name) => (name.startsWith(INSTALL_PREFIX) ? name.slice(INSTALL_PREFIX.length) : undefined);

/** The problem of one link of the package, or undefined: it is a symbolic link inside a bundled tool's folder, and the build folder has it with the same text. */
function linkProblem(link, { buildLinks, toolNames, toolsRoot }) {
  const rel = insideInstall(link.name);
  const tool = rel?.startsWith(toolsRoot) ? rel.slice(toolsRoot.length).split('/')[0] : undefined;
  if (tool === undefined || !toolNames.includes(tool)) return `${link.name} is a link outside a bundled tool's folder`;
  if (link.type !== 'l') return `${link.name} is a hard link (the build folder holds symbolic links only)`;
  if (!buildLinks.has(rel)) return `${link.name} is a link the build folder does not have`;
  return buildLinks.get(rel) === link.target ? undefined : `${link.name} points to "${link.target}", in the build folder to "${buildLinks.get(rel)}"`;
}

/** The links' requirement: each link of the package is inside a bundled tool's folder with the text it has in the build folder, and the two sets are the same. */
function linkRequirement(entries, { buildLinks, toolNames, keyOfTools }) {
  const links = entries.filter((entry) => entry.type === 'l' || entry.type === 'h');
  const context = { buildLinks, toolNames, toolsRoot: `resources/aim/tools/${keyOfTools}/` };
  const problems = links.map((link) => linkProblem(link, context)).filter((problem) => problem !== undefined);
  const held = new Set(links.map((link) => insideInstall(link.name)));
  for (const rel of buildLinks.keys()) if (!held.has(rel)) problems.push(`${rel} is a link of the build folder that the package does not hold`);
  return result(`every one of the ${links.length} links is inside a bundled tool's folder with the build folder's text, and no other link is in the package`, problems);
}

/** The executable regular files of the package below the install folder: their paths below it (a file is executable when its owner may run it; a set-uid file is executable too). */
const packageExecutables = (entries) => new Set(entries.filter((entry) => entry.type === '-' && 'xs'.includes(entry.perm[2])).flatMap((entry) => insideInstall(entry.name) ?? []));

/** The executable files' requirement: the files the build folder makes executable (the tools' programs among them) are the ones the package makes executable, neither more nor fewer. */
function executableRequirement(entries, buildExecutables) {
  const held = packageExecutables(entries);
  const problems = [
    ...[...buildExecutables].filter((rel) => !held.has(rel)).map((rel) => rel + ' is executable in the build folder and not in the package'),
    ...[...held].filter((rel) => !buildExecutables.has(rel)).map((rel) => rel + ' is executable in the package and not in the build folder'),
  ];
  return result(`the ${buildExecutables.size} executable files of the build folder are the executable files of the package, and no other`, problems);
}

/** The layout's requirements: every required file is a plain file below the install folder, and the programs are executable by all. */
function layoutRequirements(entries, expected) {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const entryOf = (file) => byName.get(INSTALL_PREFIX + file);
  const missing = expected.required.filter((file) => entryOf(file)?.type !== '-').map((file) => `${INSTALL_FOLDER}/${file} is missing`);
  const programs = [LINUX_EXECUTABLE, 'chrome-sandbox', `resources/aim/node/${nodeProgramOf(expected.keyOfTools)}`];
  const notExecutable = programs.filter((file) => entryOf(file) !== undefined && !/^r.xr.xr.x$/.test(entryOf(file).perm)).map((file) => `${INSTALL_FOLDER}/${file} is ${modeOf(entryOf(file))}`);
  return [
    result(`the ${expected.required.length} files of the Linux app's required list are in ${INSTALL_FOLDER}`, missing),
    result('the program, the sandbox helper and Node are executable by all (0755) in the package', notExecutable),
  ];
}

/**
 * Holds a package, as `readDeb` read it (`raw`: `control` and `contents` as the text `dpkg-deb -f` and `-c` print, `scripts` (`{ name: { bytes, mode } }`), `files` (a Map from entry name to bytes),
 * `buildLinks` (a Map from a link's path below the build folder to its text) and `toolNames`), against `expected`. Returns the requirement lines, `[{ text, ok, detail }]`.
 */
export function checkDeb(raw, expected) {
  const entries = parseListing(raw.contents);
  return [
    ...controlRequirements(parseControl(raw.control), expected),
    ...scriptRequirements(raw.scripts, expected),
    ...entryRequirements(entries),
    ...menuRequirements(entries, raw.files),
    appArmorRequirement(raw.files, expected),
    linkRequirement(entries, { buildLinks: raw.buildLinks, toolNames: raw.toolNames, keyOfTools: expected.keyOfTools }),
    executableRequirement(entries, raw.buildExecutables),
    ...layoutRequirements(entries, expected),
  ];
}

/** The lines of what `checkDeb` found and the verdict: `{ lines, ok }`. */
export function report(results) {
  const lines = results.map((one) => (one.ok ? `deb-check: ok    ${one.text}` : `deb-check: FAIL  ${one.text}: ${one.detail}`));
  const failed = results.filter((one) => !one.ok).length;
  lines.push(failed === 0 ? `deb-check: PASSED (${results.length} requirements)` : `deb-check: FAILED (${failed} of ${results.length} requirements)`);
  return { lines, ok: failed === 0 };
}

// ── Reading a package ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const DPKG_DEB = '/usr/bin/dpkg-deb';
const BASH = '/bin/bash';

/** `{ status, stdout, stderr }` of a program started by its absolute path, its output as bytes. */
function defaultExec(file, args) {
  const done = spawnSync(file, args, { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
  return { status: done.status, stdout: done.stdout ?? Buffer.alloc(0), stderr: done.stderr ?? Buffer.alloc(0), error: done.error };
}

/** The links of a folder: Map from the path below it (with `/`) to the text each link holds. */
export function collectLinks(folder, { find = findLinks, readlink = (file) => readlinkSync(file, 'utf8') } = {}) {
  return new Map(find(folder).map((link) => [path.relative(folder, link).split(path.sep).join('/'), readlink(link)]));
}

/** The executable regular files of a folder: a Set of their paths below it (with `/`); a file is executable when its owner may run it. Links are not followed and not counted. */
export function collectExecutables(folder, { readdir = (dir) => readdirSync(dir), lstat = (file) => lstatSync(file) } = {}) {
  const found = new Set();
  const walk = (dir, prefix) => {
    for (const name of readdir(dir)) {
      const file = path.join(dir, name);
      const stats = lstat(file);
      if (stats.isDirectory()) walk(file, prefix + name + '/');
      else if (stats.isFile() && (stats.mode & 0o100) !== 0) found.add(prefix + name);
    }
  };
  walk(folder, '');
  return found;
}

/** The names of the folders directly below `<unpacked>/resources/aim/tools/<key>`, none when there is no such folder. */
function toolNamesOf(unpacked, key) {
  const folder = path.join(unpacked, 'resources', 'aim', 'tools', key);
  try {
    return lstatSync(folder).isDirectory() ? readdirSync(folder) : [];
  } catch {
    return [];
  }
}

/** Runs `file args`, and throws with what it printed when it did not end 0. */
function mustRun(exec, file, args) {
  const done = exec(file, args);
  if (done.status === 0) return done.stdout;
  throw new Error(`${path.basename(file)} ${args.join(' ')} ended with ${done.status ?? done.error?.message}: ${Buffer.from(done.stderr ?? '').toString('utf8').trim()}`);
}

/** One file of the package's data (`name` as `dpkg-deb -c` writes it): its bytes, or undefined when `tar` finds none. The package is never unpacked as a whole. */
function readEntry(exec, deb, name) {
  const done = exec(BASH, ['-c', 'set -o pipefail; /usr/bin/dpkg-deb --fsys-tarfile "$1" | /usr/bin/tar -xO "$2"', 'deb-check', deb, name]);
  return done.status === 0 ? done.stdout : undefined;
}

/** The four control scripts of the package, extracted by `dpkg-deb -e` into `scratch`: `{ name: { bytes, mode } }`, one missing from the package is missing here. */
function readScripts(scratch, fsOps) {
  const scripts = {};
  for (const name of SCRIPT_NAMES) {
    const file = path.join(scratch, name);
    try {
      scripts[name] = { bytes: fsOps.read(file), mode: fsOps.mode(file) };
    } catch {
      // the package has no such script: the requirement says so
    }
  }
  return scripts;
}

/**
 * Reads what `checkDeb` needs from the package `deb` and the build folder `unpacked`: the control fields, the contents, the four control scripts (`dpkg-deb -e` into `scratch`, a folder the caller
 * made), the menu entry and the AppArmor profile, and the links of the build folder. `exec(file, args)` is the test seam for every program; `fsOps` for the files.
 */
export function readDeb({ deb, unpacked, scratch, keyOfTools, exec = defaultExec, fsOps = { read: (file) => readFileSync(file), mode: (file) => lstatSync(file).mode } }) {
  const control = mustRun(exec, DPKG_DEB, ['-f', deb]).toString('utf8');
  const contents = mustRun(exec, DPKG_DEB, ['-c', deb]).toString('utf8');
  mustRun(exec, DPKG_DEB, ['-e', deb, scratch]);
  const scripts = readScripts(scratch, fsOps);
  const files = new Map([MENU_ENTRY_PATH, APPARMOR_PROFILE_PATH].map((name) => [name, readEntry(exec, deb, name)]).filter(([, bytes]) => bytes !== undefined));
  return { control, contents, scripts, files, buildLinks: collectLinks(unpacked), buildExecutables: collectExecutables(unpacked), toolNames: toolNamesOf(unpacked, keyOfTools) };
}

// ── The command ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The value of `--name=value` in `argv`, or undefined. */
const argument = (argv, name) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

/** Runs the whole check on a package; returns `{ lines, ok }`. `scratch` is an empty folder of the caller's own, for the control scripts. */
export function checkFiles({ deb, unpacked, scratch, arch = 'x64', version, root = ROOT, exec }) {
  const expected = expectations({ root, arch, ...(version === undefined ? {} : { version }) });
  const raw = readDeb({ deb, unpacked, scratch, keyOfTools: expected.keyOfTools, ...(exec === undefined ? {} : { exec }) });
  const made = report(attachFindings(checkDeb(raw, expected), { scratch }));
  const named = path.basename(deb) === expected.fileName;
  const nameLine = named ? [] : [`deb-check: FAIL  the file is named ${path.basename(deb)}, not ${expected.fileName}`];
  return { lines: [`deb-check: ${path.basename(deb)} against ${path.basename(unpacked)}`, ...nameLine, ...made.lines], ok: made.ok && named };
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;

if (isMain) {
  const argv = process.argv.slice(2);
  const [deb, unpacked, scratch] = ['deb', 'unpacked', 'scratch'].map((name) => argument(argv, name));
  if (deb === undefined || unpacked === undefined || scratch === undefined) {
    process.stderr.write('usage: node scripts/deb-check.mjs --deb=<file> --unpacked=<folder> --scratch=<an empty folder of your own> [--arch=x64|arm64] [--version=<release>]\n');
    process.exitCode = 2;
  } else {
    try {
      const made = checkFiles({ deb: path.resolve(deb), unpacked: path.resolve(unpacked), scratch: path.resolve(scratch), arch: argument(argv, 'arch') ?? 'x64', version: argument(argv, 'version') });
      process.stdout.write(`${made.lines.join('\n')}\n`);
      process.exitCode = made.ok ? 0 : 1;
    } catch (error) {
      process.stderr.write(`deb-check: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
