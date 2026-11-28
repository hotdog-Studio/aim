// Tests for scripts/deb-check.mjs (design 6.10, Task 231): the reading of a built .deb. The logic runs on every machine over recorded outputs of `dpkg-deb` as text (the formats were recorded in
// the lane image with dpkg-deb 1.21) and over a made-up package that is built from the configuration's own constants; the real `dpkg-deb`, `tar` and bash read a real package on Linux only
// (the group posix-archive-tools of scripts/platform-skips.json). Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  APPARMOR_PROFILE_PATH, MENU_ENTRY_PATH, attachFindings, bashSingleQuoteEscape, checkDeb, checkFiles, collectLinks, expectations, iconPath, packagerTemplates, parseControl, parseDesktopEntry, parseListing, postinstSteps,
  readDeb, report, substituteTemplate, templateOptions,
} from './deb-check.mjs';
import { LINUX_ICON_SIZES } from './app-icons.mjs';
import { DEB_DEPENDS, DEB_RECOMMENDS } from '../apps/desktop/electron-builder.config.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const NOT_LINUX = process.platform !== 'linux' && 'Linux only: the real dpkg-deb, tar and bash of the system (the same logic runs over recorded outputs on every machine)';

// ── Recorded outputs of dpkg-deb (lane image, dpkg 1.21.x) ──────────────────────────────────────────────────────────────────────────────

const RECORDED_CONTROL = `Package: aim
Version: 1.19.8
Architecture: amd64
Maintainer: Thomas Southcott
Section: graphics
Priority: optional
Homepage: https://github.com/hotdog-Studio/aim
Depends: libgtk-3-0 | libgtk-3-0t64, libnotify4
Recommends: libappindicator3-1, gphoto2
Vendor: Thomas Southcott
License: MIT
Description: AIM, the Automatic Import Machine
 An import tool.
 More.
`;

const RECORDED_LISTING = `drwxr-xr-x root/root         0 2026-11-26 09:52 ./
drwxr-xr-x root/root         0 2026-11-26 09:52 ./opt/
-rwxr-xr-x root/root         2 2026-11-26 09:52 ./opt/AIM/aim
-rwsr-xr-x root/root         2 2026-11-26 09:52 ./opt/AIM/chrome-sandbox
-rw-r--r-- root/root         2 2026-11-26 09:52 ./opt/AIM/with space
drwxrwxr-x 0/0               0 2026-11-26 09:52 ./opt/AIM/open/
lrwxrwxrwx root/root         0 2026-11-26 09:52 ./opt/AIM/resources/aim/tools/linux-x64/hugin/lib/libfoo.so -> libfoo.so.1
hrwxr-xr-x root/root         0 2026-11-26 09:52 ./opt/AIM/twin link to ./opt/AIM/aim
`;

describe('what dpkg-deb prints, parsed', () => {
  it('reads the control fields, a continuation line joined to its field', () => {
    const fields = parseControl(RECORDED_CONTROL);
    assert.equal(fields.get('Package'), 'aim');
    assert.equal(fields.get('Depends'), 'libgtk-3-0 | libgtk-3-0t64, libnotify4');
    assert.equal(fields.get('Description'), 'AIM, the Automatic Import Machine\nAn import tool.\nMore.');
    assert.equal(fields.get('Maintainer'), 'Thomas Southcott');
    assert.equal(fields.size, 12);
  });

  it('reads the listing: type, the nine permission characters, owner and group (names or numbers), the name with a blank in it, and what a link points to', () => {
    const entries = parseListing(RECORDED_LISTING);
    assert.equal(entries.length, 8);
    assert.deepEqual(entries[2], { type: '-', perm: 'rwxr-xr-x', owner: 'root', group: 'root', size: 2, name: './opt/AIM/aim', target: undefined });
    assert.equal(entries[3].perm, 'rwsr-xr-x');
    assert.equal(entries[4].name, './opt/AIM/with space');
    assert.deepEqual([entries[5].owner, entries[5].group, entries[5].perm], ['0', '0', 'rwxrwxr-x']);
    assert.deepEqual([entries[6].type, entries[6].name, entries[6].target], ['l', './opt/AIM/resources/aim/tools/linux-x64/hugin/lib/libfoo.so', 'libfoo.so.1']);
    assert.deepEqual([entries[7].type, entries[7].name, entries[7].target], ['h', './opt/AIM/twin', './opt/AIM/aim']);
  });

  it('skips a line that is not an entry (a warning, a blank line, a total)', () => {
    assert.deepEqual(parseListing('dpkg-deb: warning: something\n\ntotal 4\n'), []);
  });

  it('reads the desktop entry\'s fields of its group only, and nothing from a text that has none', () => {
    const entry = parseDesktopEntry('[Desktop Entry]\nName=AIM\nExec=/opt/AIM/aim %U\n\n[Desktop Action x]\nName=Other\n');
    assert.deepEqual([...entry], [['Name', 'AIM'], ['Exec', '/opt/AIM/aim %U']]);
    assert.equal(parseDesktopEntry(undefined), undefined);
    assert.equal(parseDesktopEntry('just text'), undefined);
  });
});

describe('the packager\'s templates, substituted the way the packager does', () => {
  it('replaces ${name} and <%= name %> by the value, and says so when a template has a macro there is no value for (a packager upgrade that adds one is seen)', () => {
    assert.equal(substituteTemplate('a ${x} b <%=y%>', { x: '1', y: '2' }), 'a 1 b 2');
    assert.throws(() => substituteTemplate('${other}', { x: '1' }), /macro other, which this check has no value for/);
    assert.throws(() => substituteTemplate('${toString}', {}), /macro toString/, 'a name of Object.prototype is no macro');
  });

  it('escapes a single quote in a value for a bash single-quoted string, and not for the AppArmor template', () => {
    assert.equal(bashSingleQuoteEscape("O'Brien"), String.raw`O'\''Brien`);
    assert.equal(templateOptions().bash.executable, 'aim');
    assert.equal(templateOptions().appArmor.sanitizedProductName, 'AIM');
  });

  it('are read from the installed packager and hold the three steps after substitution (the post-install script, the post-removal script, the profile)', () => {
    const templates = packagerTemplates();
    const options = templateOptions();
    const postinst = substituteTemplate(templates.afterInstall, options.bash);
    for (const step of postinstSteps()) for (const needle of step.needles) assert.ok(postinst.includes(needle), `${step.name}: ${needle}`);
    assert.match(substituteTemplate(templates.afterRemove, options.bash), /update-alternatives --remove 'aim' '\/opt\/AIM\/aim'/);
    assert.match(substituteTemplate(templates.appArmor, options.appArmor), /profile "aim" "\/opt\/AIM\/aim" flags=\(unconfined\)/);
  });
});

// ── A made-up package, from the configuration's own constants ───────────────────────────────────────────────────────────────────────────

const expected = expectations({ root: ROOT, version: '1.19.8' });
const LINKS = new Map([
  ['resources/aim/tools/linux-x64/hugin/lib/libfoo.so', 'libfoo.so.1'],
  ['resources/aim/tools/linux-x64/ffmpeg/lib/libbar.so', '../../hugin/lib/libfoo.so.1'],
]);

const listLine = (mode, name, target) => {
  const arrow = target === undefined ? '' : ' -> ' + target;
  return `${mode} root/root         0 2026-11-26 10:00 ${name}${arrow}`;
};

/** The text a good package's `dpkg-deb -c` would print: the required files, the menu entry, the icons, the profile and the links; programs 0755, the rest 0644. */
function goodListing() {
  const lines = [listLine('drwxr-xr-x', './'), listLine('drwxr-xr-x', './opt/AIM/')];
  const programs = new Set(['aim', 'chrome-sandbox', 'resources/aim/node/bin/node']);
  for (const file of expected.required) lines.push(listLine(programs.has(file) ? '-rwxr-xr-x' : '-rw-r--r--', `./opt/AIM/${file}`));
  lines.push(listLine('-rw-r--r--', './opt/AIM/resources/apparmor-profile'), listLine('-rw-r--r--', MENU_ENTRY_PATH));
  for (const size of LINUX_ICON_SIZES) lines.push(listLine('-rw-r--r--', iconPath(size)));
  for (const [rel, target] of LINKS) lines.push(listLine('lrwxrwxrwx', `./opt/AIM/${rel}`, target));
  return `${lines.join('\n')}\n`;
}

const GOOD_MENU = '[Desktop Entry]\nName=AIM\nExec=/opt/AIM/aim %U\nTerminal=false\nType=Application\nIcon=aim\nStartupWMClass=aim\nComment=AIM, the Automatic Import Machine, as a desktop app\nCategories=Graphics;Photography;\n';

/** A package as `readDeb` would hand it over, with nothing wrong. */
function goodRaw() {
  const control = [
    'Package: aim', 'Version: 1.19.8', 'Architecture: amd64', 'Maintainer: Thomas Southcott', 'Section: graphics', 'Priority: optional', 'Homepage: https://github.com/hotdog-Studio/aim',
    `Depends: ${DEB_DEPENDS.join(', ')}`, 'Recommends: libappindicator3-1, gphoto2', 'Vendor: Thomas Southcott', 'License: MIT', 'Description: AIM, the Automatic Import Machine', ' An import tool.', '',
  ].join('\n');
  return {
    control,
    contents: goodListing(),
    scripts: {
      preinst: { bytes: Buffer.from(expected.shipped.preinst), mode: 0o755 },
      prerm: { bytes: Buffer.from(expected.shipped.prerm), mode: 0o755 },
      postinst: { bytes: Buffer.from(expected.templates.postinst.text), mode: 0o755 },
      postrm: { bytes: Buffer.from(expected.templates.postrm.text), mode: 0o755 },
    },
    files: new Map([[MENU_ENTRY_PATH, Buffer.from(GOOD_MENU)], [APPARMOR_PROFILE_PATH, Buffer.from(expected.templates.appArmor.text)]]),
    buildLinks: new Map(LINKS),
    buildExecutables: new Set(['aim', 'chrome-sandbox', 'resources/aim/node/bin/node']),
    toolNames: ['hugin', 'ffmpeg'],
  };
}

const failing = (raw) => checkDeb(raw, expected).filter((one) => !one.ok);
/** The listing without the line of the entry `name`. */
const without = (contents, name) => contents.split('\n').filter((line) => !line.includes(` ${name}`)).join('\n');

describe('a good package', () => {
  it('passes every requirement, and the report says how many and ends with a verdict line', () => {
    const results = checkDeb(goodRaw(), expected);
    assert.deepEqual(results.filter((one) => !one.ok), []);
    assert.ok(results.length >= 28, `${results.length} requirements`);
    const made = report(results);
    assert.equal(made.ok, true);
    assert.equal(made.lines.length, results.length + 1);
    assert.equal(made.lines[0], 'deb-check: ok    control Package is aim');
    assert.equal(made.lines.at(-1), `deb-check: PASSED (${results.length} requirements)`);
  });

  it('has one line for each of: the ten control fields, the scripts, the ownership and the modes, the menu entry and the icons, the profile, the links, the layout', () => {
    const texts = checkDeb(goodRaw(), expected).map((one) => one.text);
    for (const part of ['control Package', 'control Version', 'control Architecture', 'control Section', 'control Maintainer', 'control Vendor', 'control Homepage', 'control License', 'control Depends', 'control Recommends',
      'preinst is byte for byte', 'prerm is byte for byte', 'postinst is the packager', 'postrm is the packager', 'postinst holds the /usr/bin link', "postinst holds Chromium's sandbox mode rule", 'postinst holds the AppArmor profile',
      'control scripts are executable', 'owned by root:root', 'set-uid or set-gid', 'writable by its group', 'the menu entry is at', 'the menu entry holds, field by field', 'the icons are at', 'apparmor-profile is the packager',
      'links is inside a bundled tool', 'executable files of the build folder are the executable files of the package', 'files of the Linux app', 'executable by all']) {
      assert.ok(texts.some((text) => text.includes(part)), part);
    }
  });
});

describe('a package with something wrong is refused, and the line says what', () => {
  it('a Version with a build-number suffix, another Package or Architecture, a Maintainer or Vendor with an address, another Homepage', () => {
    const raw = goodRaw();
    raw.control = raw.control.replace('Version: 1.19.8', 'Version: 1.19.8-4242').replace('Architecture: amd64', 'Architecture: arm64').replace('Maintainer: Thomas Southcott', 'Maintainer: Thomas Southcott <t@example.org>').replace('Vendor: Thomas Southcott', 'Vendor: hotdog Studio').replace('Package: aim', 'Package: AIM').replace('graphics', 'utils');
    const found = failing(raw);
    assert.deepEqual(found.map((one) => one.text.split(' is ')[0]), ['control Package', 'control Version', 'control Architecture', 'control Section', 'control Maintainer', 'control Vendor']);
    assert.match(found[1].detail, /Version is "1\.19\.8-4242"/);
    assert.match(found[4].detail, /not the name "Thomas Southcott" with no address/);
  });

  it('a missing field is said to be missing', () => {
    const raw = goodRaw();
    raw.control = raw.control.replace('License: MIT\n', '').replace('Recommends: libappindicator3-1, gphoto2\n', '');
    assert.deepEqual(failing(raw).map((one) => one.detail), ['License is missing', 'Recommends is missing']);
  });

  it('Recommends is exactly the configuration\'s list, the packager\'s default and then gphoto2: the default alone, gphoto2 alone, another order and an extra entry are each refused', () => {
    assert.equal(DEB_RECOMMENDS.join(', '), 'libappindicator3-1, gphoto2', 'the line the recorded control files carry');
    assert.deepEqual(failing(goodRaw()), []);
    const spaced = goodRaw();
    spaced.control = spaced.control.replace('Recommends: libappindicator3-1, gphoto2', 'Recommends: libappindicator3-1,gphoto2');
    assert.deepEqual(failing(spaced), [], 'the list is read, not compared as text: how the joiner spaces it does not matter');
    for (const [got, why] of [['libappindicator3-1', 'the default alone'], ['gphoto2', 'gphoto2 alone'], ['gphoto2, libappindicator3-1', 'another order'], ['libappindicator3-1, gphoto2, extra', 'an extra entry']]) {
      const raw = goodRaw();
      raw.control = raw.control.replace('Recommends: libappindicator3-1, gphoto2', `Recommends: ${got}`);
      const found = failing(raw);
      assert.equal(found.length, 1, why);
      assert.match(found[0].text, /control Recommends is the packager's default and then gphoto2/);
      assert.equal(found[0].detail, `Recommends is "${got}"`, why);
    }
  });

  it('a Depends that lost an alternative, one that gained an entry, and one with the bar written another way (it is read, not compared as text)', () => {
    const raw = goodRaw();
    raw.control = raw.control.replace('libgtk-3-0 | libgtk-3-0t64', 'libgtk-3-0');
    assert.equal(failing(raw).length, 1);
    assert.match(failing(raw)[0].detail, /the configuration's list is "libgtk-3-0 \| libgtk-3-0t64, /);
    raw.control = goodRaw().control.replace('libgtk-3-0 | libgtk-3-0t64', 'libgtk-3-0|libgtk-3-0t64').replace('libuuid1, ', '');
    assert.equal(failing(raw).length, 1, 'a missing entry still fails');
    raw.control = goodRaw().control.replace('libgtk-3-0 | libgtk-3-0t64', 'libgtk-3-0  |  libgtk-3-0t64');
    assert.deepEqual(failing(raw), []);
  });

  it('a preinst or prerm that is not the shipped file (one byte), a missing one, and one that is not executable', () => {
    const raw = goodRaw();
    raw.scripts.preinst = { bytes: Buffer.concat([expected.shipped.preinst, Buffer.from('\n')]), mode: 0o755 };
    delete raw.scripts.prerm;
    raw.scripts.postrm = { ...raw.scripts.postrm, mode: 0o644 };
    const found = failing(raw);
    assert.deepEqual(found.map((one) => one.text.split(' ')[0]), ['preinst', 'prerm', 'the']);
    assert.match(found[0].detail, /preinst differs from the shipped file/);
    assert.equal(found[1].detail, 'no prerm in the package');
    assert.match(found[2].detail, /prerm is not executable; postrm is not executable/);
  });

  it('a postinst or postrm that is not the packager\'s template after its substitution (the packager changed it, or fpm did), and the steps it no longer holds', () => {
    const raw = goodRaw();
    raw.scripts.postinst = { bytes: Buffer.from(expected.templates.postinst.text.replace("chmod 4755 '/opt/AIM/chrome-sandbox'", 'true')), mode: 0o755 };
    raw.scripts.postrm = { bytes: Buffer.from(`${expected.templates.postrm.text}echo more\n`), mode: 0o755 };
    const found = failing(raw);
    assert.equal(found.length, 3);
    assert.match(found[0].text, /^postinst is the packager's own after-install template/);
    assert.match(found[1].text, /^postrm is the packager's own after-remove template/);
    assert.match(found[2].text, /^postinst holds Chromium's sandbox mode rule/);
    assert.match(found[2].detail, /no "chmod 4755 '\/opt\/AIM\/chrome-sandbox'"/);
  });

  it('a template with a macro there is no value for fails with the packager\'s sentence instead of being skipped', () => {
    const changed = { ...expected, templates: { ...expected.templates, postinst: { error: "after-install.tpl: the packager's template uses the macro newThing, which this check has no value for" } } };
    const found = checkDeb(goodRaw(), changed).filter((one) => !one.ok);
    assert.match(found[0].detail, /the macro newThing/);
  });

  it('an entry owned by someone else, a set-uid and a set-gid one, a file writable by its group and a folder writable by others (a link\'s own mode is not a mode)', () => {
    const raw = goodRaw();
    raw.contents = raw.contents
      .replace('-rw-r--r-- root/root         0 2026-11-26 10:00 ./opt/AIM/LICENSE.electron.txt', '-rw-r--r-- node/node         0 2026-11-26 10:00 ./opt/AIM/LICENSE.electron.txt')
      .replace('-rwxr-xr-x root/root         0 2026-11-26 10:00 ./opt/AIM/chrome-sandbox', '-rwsr-xr-x root/root         0 2026-11-26 10:00 ./opt/AIM/chrome-sandbox')
      .replace('-rw-r--r-- root/root         0 2026-11-26 10:00 ./opt/AIM/resources/app.asar', '-rw-rw-r-- root/root         0 2026-11-26 10:00 ./opt/AIM/resources/app.asar')
      .replace('drwxr-xr-x root/root         0 2026-11-26 10:00 ./opt/AIM/', 'drwxr-xrwx root/root         0 2026-11-26 10:00 ./opt/AIM/');
    const found = failing(raw);
    assert.deepEqual(found.map((one) => one.text.slice(0, 30)), [`every one of the ${parseListing(raw.contents).length} entries is`.slice(0, 30), 'no entry is set-uid or set-gid', 'no entry is writable by its gr', 'the program, the sandbox helpe']);
    assert.match(found[0].detail, /LICENSE\.electron\.txt is node\/node/);
    assert.match(found[1].detail, /chrome-sandbox is -rwsr-xr-x/);
    assert.match(found[2].detail, /\.\/opt\/AIM\/ is drwxr-xrwx; \.\/opt\/AIM\/resources\/app\.asar is -rw-rw-r--/);
    assert.deepEqual(failing(goodRaw()), [], 'the links of the good package are lrwxrwxrwx and are not read as writable by others');
  });

  it('root is root by name or by number (an archive written with numeric ids lists 0/0), the line says which form it saw, and nothing else passes as root', () => {
    const numbers = goodRaw();
    numbers.contents = numbers.contents.replaceAll(' root/root ', ' 0/0 ');
    assert.deepEqual(failing(numbers), []);
    const line = checkDeb(numbers, expected).find((one) => one.text.includes('owned by root:root'));
    assert.match(line.text, /^every one of the \d+ entries is owned by root:root \(listed by number: 0\/0\)$/);
    assert.match(checkDeb(goodRaw(), expected).find((one) => one.text.includes('owned by root:root')).text, /\(listed by name: root\/root\)$/);
    const mixed = goodRaw();
    mixed.contents = mixed.contents.replace(' root/root ', ' 0/root ');
    assert.deepEqual(failing(mixed), []);
    assert.match(checkDeb(mixed, expected).find((one) => one.text.includes('owned by root:root')).text, /\(listed by name and by number: root\/root and 0\/0\)$/);
    const other = goodRaw();
    other.contents = other.contents.replace(' root/root         0 2026-11-26 10:00 ./opt/AIM/LICENSE.electron.txt', ' 1000/1000 0 2026-11-26 10:00 ./opt/AIM/LICENSE.electron.txt').replace(' root/root         0 2026-11-26 10:00 ./opt/AIM/resources/app.asar', ' node/node 0 2026-11-26 10:00 ./opt/AIM/resources/app.asar').replace(' root/root         0 2026-11-26 10:00 ./opt/AIM/aim', ' 0/1000 0 2026-11-26 10:00 ./opt/AIM/aim');
    const [one] = failing(other);
    assert.match(one.text, /owned by root:root/);
    assert.equal(one.detail, './opt/AIM/aim is 0/1000; ./opt/AIM/LICENSE.electron.txt is 1000/1000; ./opt/AIM/resources/app.asar is node/node');
  });

  it('a failing ownership or mode requirement keeps EVERY entry it found: the line shows the first six, says how many there are and where the whole list is, and the file holds one entry per line', () => {
    const raw = goodRaw();
    for (let n = 1; n <= 9; n += 1) raw.contents += listLine('-rwsr-xr-x', './opt/AIM/resources/aim/tools/linux-x64/hugin/bin/p' + n) + '\n' + listLine('-rw-rw-r--', './opt/AIM/resources/aim/tools/linux-x64/hugin/share/w' + n) + '\n';
    raw.contents = raw.contents.replace(' root/root         0 2026-11-26 10:00 ./opt/AIM/LICENSE.electron.txt', ' node/node 0 2026-11-26 10:00 ./opt/AIM/LICENSE.electron.txt');
    const written = new Map();
    const results = attachFindings(checkDeb(raw, expected), { scratch: '/scratch', write: (file, text) => written.set(file, text) });
    const by = (part) => results.find((one) => one.text.includes(part));
    const setid = by('set-uid or set-gid');
    assert.match(setid.detail, /^(?:[^;]+; ){5}[^;]+; and 3 more; all 9 are listed in [\\/]scratch[\\/]findings-set-id\.txt$/);
    const file = path.join('/scratch', 'findings-set-id.txt');
    assert.equal(written.get(file).split('\n').filter((line) => line !== '').length, 9);
    assert.ok(written.get(file).includes('p9 is -rwsr-xr-x'), 'the ninth is in the file though the line shows six');
    assert.equal(written.get(path.join('/scratch', 'findings-writable.txt')).split('\n').filter((line) => line !== '').length, 9);
    assert.match(by('owned by root:root').detail, /LICENSE\.electron\.txt is node\/node; all 1 are listed in /);
    assert.deepEqual([...written.keys()].toSorted(), ['findings-owners.txt', 'findings-set-id.txt', 'findings-writable.txt'].map((name) => path.join('/scratch', name)));
  });

  it('writes nothing for a requirement that holds, and leaves the other requirements\' lines as they were', () => {
    const written = new Map();
    const before = checkDeb(goodRaw(), expected);
    const after = attachFindings(before, { scratch: '/scratch', write: (file, text) => written.set(file, text) });
    assert.equal(written.size, 0);
    assert.deepEqual(after.map((one) => [one.text, one.ok, one.detail]), before.map((one) => [one.text, one.ok, one.detail]));
  });

  it('a menu entry with another Exec, a field missing, a field no one asked for; and an entry that is not in the package', () => {
    const raw = goodRaw();
    raw.files.set(MENU_ENTRY_PATH, Buffer.from(GOOD_MENU.replace('Exec=/opt/AIM/aim %U', 'Exec=/opt/AIM/aim').replace('Terminal=false\n', '').replace('Type=Application', 'Type=Application\nMimeType=x/y')));
    const found = failing(raw);
    assert.equal(found.length, 1);
    assert.match(found[0].detail, /Exec is "\/opt\/AIM\/aim", expected "\/opt\/AIM\/aim %U"; Terminal is missing, expected "false"; MimeType is a field no one asked for/);
    raw.contents = without(goodRaw().contents, MENU_ENTRY_PATH);
    raw.files.delete(MENU_ENTRY_PATH);
    assert.deepEqual(failing(raw).map((one) => one.text.slice(0, 22)), ['the menu entry is at /', 'the menu entry holds, ']);
  });

  it('an icon of the set that is missing', () => {
    const raw = goodRaw();
    raw.contents = without(raw.contents, iconPath(512));
    assert.deepEqual(failing(raw).map((one) => one.detail), ['/usr/share/icons/hicolor/512x512/apps/aim.png is missing']);
  });

  it('a profile that is not the packager\'s template after its substitution, and no profile at all', () => {
    const raw = goodRaw();
    raw.files.set(APPARMOR_PROFILE_PATH, Buffer.from('profile x {}\n'));
    assert.match(failing(raw)[0].detail, /differs from the packager's template/);
    raw.files.delete(APPARMOR_PROFILE_PATH);
    assert.match(failing(raw)[0].detail, /is not in the package/);
  });

  it('a link outside a tool\'s folder, one with other text than in the build folder, one the build folder does not have, a hard link, and a link of the build folder that the package lost', () => {
    const raw = goodRaw();
    raw.contents += `${listLine('lrwxrwxrwx', './opt/AIM/aim-link', '/etc/passwd')}\n${listLine('lrwxrwxrwx', './usr/bin/aim', '/opt/AIM/aim')}\n`;
    raw.contents = raw.contents.replace('-> libfoo.so.1', '-> libfoo.so.2');
    raw.contents += `${listLine('lrwxrwxrwx', './opt/AIM/resources/aim/tools/linux-x64/hugin/lib/extra.so', 'x')}\nhrwxr-xr-x root/root         0 2026-11-26 10:00 ./opt/AIM/resources/aim/tools/linux-x64/hugin/lib/twin link to ./opt/AIM/aim\n`;
    raw.buildLinks.set('resources/aim/tools/linux-x64/hugin/lib/gone.so', 'x');
    const [only] = failing(raw);
    assert.match(only.text, /^every one of the 6 links/);
    for (const part of ['aim-link is a link outside a bundled tool', './usr/bin/aim is a link outside', 'libfoo.so points to "libfoo.so.2", in the build folder to "libfoo.so.1"']) assert.ok(only.detail.includes(part), part);
    const small = goodRaw();
    small.buildLinks.set('resources/aim/tools/linux-x64/hugin/lib/gone.so', 'x');
    assert.equal(failing(small)[0].detail, 'resources/aim/tools/linux-x64/hugin/lib/gone.so is a link of the build folder that the package does not hold');
    const hard = goodRaw();
    hard.contents += 'hrwxr-xr-x root/root         0 2026-11-26 10:00 ./opt/AIM/resources/aim/tools/linux-x64/hugin/lib/twin link to ./opt/AIM/aim\n';
    assert.match(failing(hard)[0].detail, /twin is a hard link/);
  });

  it('a link in a folder that is a tool\'s only by its name, under another platform\'s tools folder, is outside', () => {
    const raw = goodRaw();
    raw.contents += `${listLine('lrwxrwxrwx', './opt/AIM/resources/aim/tools/linux-arm64/hugin/lib/x.so', 'y')}\n`;
    assert.match(failing(raw)[0].detail, /linux-arm64\/hugin\/lib\/x\.so is a link outside a bundled tool's folder/);
  });

  it('a required file that is missing or is not a plain file, and a program that is not executable by all', () => {
    const raw = goodRaw();
    raw.contents = without(raw.contents, './opt/AIM/resources/aim/start.mjs').replace('-rwxr-xr-x root/root         0 2026-11-26 10:00 ./opt/AIM/aim\n', '-rwxr--r-- root/root         0 2026-11-26 10:00 ./opt/AIM/aim\n').replace('-rw-r--r-- root/root         0 2026-11-26 10:00 ./opt/AIM/resources/aim/VERSION', 'drwxr-xr-x root/root         0 2026-11-26 10:00 ./opt/AIM/resources/aim/VERSION');
    const found = failing(raw);
    assert.equal(found.length, 2);
    assert.match(found[0].detail, /\/opt\/AIM\/resources\/aim\/start\.mjs is missing; \/opt\/AIM\/resources\/aim\/VERSION is missing/);
    assert.match(found[1].detail, /\/opt\/AIM\/aim is -rwxr--r--/);
  });

  it('says the first six problems of a line and how many more there are', () => {
    const raw = goodRaw();
    for (const file of expected.required.slice(0, 9)) raw.contents = without(raw.contents, `./opt/AIM/${file}`);
    const one = failing(raw).find((line) => line.text.includes('files of the Linux app'));
    assert.match(one.detail, /^(?:[^;]+; ){5}[^;]+; and 3 more$/);
  });

  it('an executable file of the build folder that is not executable in the package (a tool\'s program that lost its bit), and one that gained it', () => {
    const raw = goodRaw();
    raw.buildExecutables.add('resources/aim/tools/linux-x64/ffmpeg/bin/ffmpeg');
    raw.contents += `${listLine('-rw-r--r--', './opt/AIM/resources/aim/tools/linux-x64/ffmpeg/bin/ffmpeg')}\n${listLine('-rwxr-xr-x', './opt/AIM/resources/aim/helper.sh')}\n${listLine('-rwxr-xr-x', './usr/share/applications/run-me')}\n`;
    const [one] = failing(raw);
    assert.match(one.text, /^the 4 executable files of the build folder are the executable files of the package, and no other$/);
    assert.equal(one.detail, 'resources/aim/tools/linux-x64/ffmpeg/bin/ffmpeg is executable in the build folder and not in the package; resources/aim/helper.sh is executable in the package and not in the build folder');
  });

  it('the report lists each failed line with its detail and counts them in the verdict', () => {
    const raw = goodRaw();
    raw.control = raw.control.replace('Version: 1.19.8', 'Version: 2.0.0');
    const made = report(checkDeb(raw, expected));
    assert.equal(made.ok, false);
    assert.ok(made.lines.some((line) => line === 'deb-check: FAIL  control Version is exactly the release\'s (1.19.8), with no build-number suffix: Version is "2.0.0"'));
    assert.match(made.lines.at(-1), /^deb-check: FAILED \(1 of \d+ requirements\)$/);
  });
});

describe('the reading, with its programs faked', () => {
  let emptyFolder;
  beforeEach(() => {
    emptyFolder = mkdtempSync(path.join(tmpdir(), 'aim-deb-check-empty-'));
  });
  afterEach(() => rmSync(emptyFolder, { recursive: true, force: true }));

  /** An `exec` that answers by program and first argument, and records every call. */
  function fakeExec() {
    const calls = [];
    const exec = (file, args) => {
      calls.push([file, ...args]);
      if (file === '/bin/bash') return args.at(-1) === MENU_ENTRY_PATH ? { status: 0, stdout: Buffer.from(GOOD_MENU) } : { status: 2, stdout: Buffer.alloc(0), stderr: Buffer.from('not found in archive') };
      if (args[0] === '-f') return { status: 0, stdout: Buffer.from(RECORDED_CONTROL) };
      if (args[0] === '-c') return { status: 0, stdout: Buffer.from(RECORDED_LISTING) };
      return { status: 0, stdout: Buffer.alloc(0) };
    };
    return { calls, exec };
  }

  it('asks dpkg-deb for the fields, the contents and the control scripts by absolute path, and reads one file of the data through a pipe of dpkg-deb and tar that never unpacks the package', () => {
    const { calls, exec } = fakeExec();
    const fsOps = { read: (file) => Buffer.from(`text of ${path.basename(file)}`), mode: () => 0o755 };
    const raw = readDeb({ deb: '/b/aim.deb', unpacked: emptyFolder, scratch: '/s', keyOfTools: 'linux-x64', exec, fsOps });
    assert.deepEqual(calls.slice(0, 3), [['/usr/bin/dpkg-deb', '-f', '/b/aim.deb'], ['/usr/bin/dpkg-deb', '-c', '/b/aim.deb'], ['/usr/bin/dpkg-deb', '-e', '/b/aim.deb', '/s']]);
    const piped = calls.slice(3);
    assert.deepEqual(piped.map((call) => call.at(-1)), [MENU_ENTRY_PATH, APPARMOR_PROFILE_PATH]);
    for (const call of piped) {
      assert.equal(call[0], '/bin/bash');
      assert.equal(call[2], 'set -o pipefail; /usr/bin/dpkg-deb --fsys-tarfile "$1" | /usr/bin/tar -xO "$2"');
      assert.equal(call[4], '/b/aim.deb', 'the name goes in as an argument, never into the shell text');
    }
    assert.equal(raw.control, RECORDED_CONTROL);
    assert.equal(raw.contents, RECORDED_LISTING);
    assert.deepEqual(Object.keys(raw.scripts), ['preinst', 'prerm', 'postinst', 'postrm']);
    assert.equal(raw.scripts.prerm.bytes.toString(), 'text of prerm');
    assert.deepEqual([...raw.files.keys()], [MENU_ENTRY_PATH], 'a file the package does not hold is not in the map');
  });

  it('says what a failing dpkg-deb printed, and leaves out a control script the package does not have', () => {
    const { exec } = fakeExec();
    const failExec = (file, args) => (args[0] === '-c' ? { status: 2, stdout: Buffer.alloc(0), stderr: Buffer.from('dpkg-deb: error: not a Debian format archive') } : exec(file, args));
    assert.throws(() => readDeb({ deb: '/b/x.deb', unpacked: emptyFolder, scratch: '/s', keyOfTools: 'linux-x64', exec: failExec }), /dpkg-deb -c \/b\/x\.deb ended with 2: dpkg-deb: error: not a Debian format archive/);
    const fsOps = { read: (file) => { if (file.endsWith('postrm')) throw new Error('ENOENT'); return Buffer.from('x'); }, mode: () => 0o755 };
    assert.deepEqual(Object.keys(readDeb({ deb: '/b/aim.deb', unpacked: emptyFolder, scratch: '/s', keyOfTools: 'linux-x64', exec, fsOps }).scripts), ['preinst', 'prerm', 'postinst']);
  });

  it('collects the links of a folder as relative paths with forward slashes and the text each holds', () => {
    const found = collectLinks('/b/unpacked', { find: () => [path.join('/b/unpacked', 'resources', 'x', 'a.so')], readlink: () => 'a.so.1' });
    assert.deepEqual([...found], [['resources/x/a.so', 'a.so.1']]);
  });
});

// ── The real programs, on a real package (Linux) ────────────────────────────────────────────────────────────────────────────────────────

describe('a real package, read by the real dpkg-deb, tar and bash', { skip: NOT_LINUX }, () => {
  let work;
  beforeEach(() => {
    work = mkdtempSync(path.join(tmpdir(), 'aim-deb-check-'));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const put = (root, rel, data, mode = 0o644) => {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
    chmodSync(file, mode);
  };

  /** Builds the build folder and the package of a good package with `dpkg-deb -b`, `sandbox` the mode of chrome-sandbox. Returns `{ deb, unpacked }`. */
  function makePackage({ sandbox = 0o755, version = '1.19.8', at = 'one' } = {}) {
    const tree = path.join(work, at, 'tree');
    const unpacked = path.join(work, at, 'linux-unpacked');
    const programs = new Set(['aim', 'chrome-sandbox', 'resources/aim/node/bin/node']);
    for (const file of expected.required) {
      put(tree, `opt/AIM/${file}`, `content of ${file}`, programs.has(file) ? 0o755 : 0o644);
      put(unpacked, file, `content of ${file}`, programs.has(file) ? 0o755 : 0o644);
    }
    chmodSync(path.join(tree, 'opt', 'AIM', 'chrome-sandbox'), sandbox);
    put(tree, 'opt/AIM/resources/apparmor-profile', expected.templates.appArmor.text);
    put(tree, MENU_ENTRY_PATH.slice(2), GOOD_MENU);
    for (const size of LINUX_ICON_SIZES) put(tree, iconPath(size).slice(2), 'png');
    for (const [rel, target] of LINKS) {
      for (const base of [path.join(tree, 'opt', 'AIM'), unpacked]) {
        mkdirSync(path.dirname(path.join(base, ...rel.split('/'))), { recursive: true });
        symlinkSync(target, path.join(base, ...rel.split('/')));
      }
    }
    mkdirSync(path.join(unpacked, 'resources', 'aim', 'tools', 'linux-x64', 'hugin'), { recursive: true });
    mkdirSync(path.join(unpacked, 'resources', 'aim', 'tools', 'linux-x64', 'ffmpeg'), { recursive: true });
    const control = `Package: aim\nVersion: ${version}\nArchitecture: amd64\nMaintainer: Thomas Southcott\nSection: graphics\nPriority: optional\nHomepage: https://github.com/hotdog-Studio/aim\nDepends: ${DEB_DEPENDS.join(', ')}\nRecommends: libappindicator3-1, gphoto2\nVendor: Thomas Southcott\nLicense: MIT\nDescription: AIM, the Automatic Import Machine\n An import tool.\n`;
    put(tree, 'DEBIAN/control', control);
    put(tree, 'DEBIAN/preinst', expected.shipped.preinst, 0o755);
    put(tree, 'DEBIAN/prerm', expected.shipped.prerm, 0o755);
    put(tree, 'DEBIAN/postinst', expected.templates.postinst.text, 0o755);
    put(tree, 'DEBIAN/postrm', expected.templates.postrm.text, 0o755);
    const deb = path.join(work, at, expected.fileName);
    execFileSync('/usr/bin/dpkg-deb', ['--root-owner-group', '-Zxz', '-b', tree, deb], { stdio: 'ignore' });
    return { deb, unpacked };
  }

  it('is passed by every requirement, read by the real programs: the control fields, the control scripts byte for byte, the owners, the menu entry, the profile, the links with their text, the layout', () => {
    const { deb, unpacked } = makePackage();
    const made = checkFiles({ deb, unpacked, scratch: path.join(work, 'ctl'), root: ROOT, version: '1.19.8' });
    assert.equal(made.ok, true, made.lines.join('\n'));
    assert.match(made.lines.at(-1), /^deb-check: PASSED \(\d+ requirements\)$/);
    assert.ok(made.lines.some((line) => line.includes('every one of the 7 links') || /links is inside/.test(line)));
  });

  it('refuses a package whose sandbox helper is set-uid (the real listing says -rwsr-xr-x) and whose version is not the release\'s, and a file that is not named for the release', () => {
    const { deb, unpacked } = makePackage({ sandbox: 0o4755, version: '1.19.8-4242' });
    const made = checkFiles({ deb, unpacked, scratch: path.join(work, 'ctl2'), root: ROOT, version: '1.19.8' });
    assert.equal(made.ok, false);
    assert.ok(made.lines.some((line) => /FAIL {2}no entry is set-uid or set-gid.*chrome-sandbox is -rwsr-xr-x/.test(line)), made.lines.join('\n'));
    assert.ok(made.lines.some((line) => /FAIL {2}control Version.*Version is "1\.19\.8-4242"/.test(line)));
    assert.ok(made.lines.some((line) => /FAIL {2}no entry is set-uid.*all 1 are listed in .*findings-set-id\.txt/.test(line)), made.lines.join('\n'));
    assert.match(readFileSync(path.join(work, 'ctl2', 'findings-set-id.txt'), 'utf8'), /^\.\/opt\/AIM\/chrome-sandbox is -rwsr-xr-x\n$/);
    const good = makePackage({ at: 'two' });
    const renamed = path.join(work, 'other.deb');
    copyFileSync(good.deb, renamed);
    const named = checkFiles({ deb: renamed, unpacked: good.unpacked, scratch: path.join(work, 'ctl4'), root: ROOT, version: '1.19.8' });
    assert.equal(named.ok, false);
    assert.ok(named.lines.includes(`deb-check: FAIL  the file is named other.deb, not ${expected.fileName}`));
  });

  it('reads the menu entry and the profile out of the data without unpacking it, and nothing for a name the package does not hold', () => {
    const { deb, unpacked } = makePackage();
    const raw = readDeb({ deb, unpacked, scratch: path.join(work, 'ctl3'), keyOfTools: 'linux-x64' });
    assert.equal(raw.files.get(MENU_ENTRY_PATH).toString('utf8'), GOOD_MENU);
    assert.equal(raw.files.get(APPARMOR_PROFILE_PATH).toString('utf8'), expected.templates.appArmor.text);
    assert.equal([...raw.buildLinks.keys()].length, 2);
    assert.deepEqual(raw.toolNames.toSorted(), ['ffmpeg', 'hugin']);
  });
});
