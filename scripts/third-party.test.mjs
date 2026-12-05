// Tests for scripts/third-party.mjs, and the check itself over this checkout: THIRD-PARTY-NOTICES.md covers every package the image ships,
// Linux x64 and arm64 builds included (Task 176). Run with `node --test scripts/third-party.test.mjs` (`corepack pnpm test:scripts`
// runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ELECTRON_LICENCE,
  baseId,
  current,
  desktopAppSection,
  electronVersionOf,
  exiftoolVersionOf,
  fetchedToolsSection,
  generate,
  homepageOf,
  imageInstalls,
  installedPackage,
  licenseOf,
  missingFrom,
  parseLockfile,
  readMap,
  render,
  rowsOf,
  shippedFrom,
  shippedIds,
  shipsOn,
} from './third-party.mjs';
import { immichClosure } from './lane-tools.mjs';

const root = path.resolve(import.meta.dirname, '..');

const LOCK = `
importers:

  .:
    devDependencies:
      lint:
        specifier: ^1
        version: 1.0.0

  apps/worker:
    dependencies:
      '@aim/core':
        specifier: workspace:*
        version: link:../../packages/core
      img:
        specifier: ^1
        version: 1.0.0(@types/node@24.0.0)

packages:

  img@1.0.0:
    resolution: {integrity: sha512-x}

  img-linux-x64@1.0.0:
    resolution: {integrity: sha512-x}
    cpu: [x64]
    os: [linux]
    libc: [glibc]

  img-linux-arm64-musl@1.0.0:
    cpu: [arm64]
    os: [linux]
    libc: [musl]

  img-win32@1.0.0:
    cpu: [x64]
    os: [win32]

  perl-tool@2.0.0:
    os: ['!win32']

  win-only-child@1.0.0:
    resolution: {integrity: sha512-x}

snapshots:

  img@1.0.0(@types/node@24.0.0):
    dependencies:
      shared: 3.0.0
    optionalDependencies:
      img-linux-x64: 1.0.0
      img-linux-arm64-musl: 1.0.0
      img-win32: 1.0.0
      perl-tool: 2.0.0

  img-linux-x64@1.0.0: {}

  img-win32@1.0.0:
    dependencies:
      win-only-child: 1.0.0

  shared@3.0.0: {}

  lint@1.0.0: {}
`;
const lock = parseLockfile(LOCK);

describe('the lockfile reader', () => {
  it('reads sections, quoted keys and inline values', () => {
    assert.equal(lock.importers['apps/worker'].dependencies['@aim/core'].version, 'link:../../packages/core');
    assert.equal(lock.packages['img-linux-x64@1.0.0'].libc, '[glibc]');
    assert.deepEqual(lock.snapshots['img-linux-x64@1.0.0'], '{}');
  });

  it('cuts the peer suffix off a reference', () => {
    assert.deepEqual([baseId('img@1.0.0(@types/node@24.0.0)'), baseId('a@1.0.0')], ['img@1.0.0', 'a@1.0.0']);
  });
});

describe('what the image loads', () => {
  it('accepts the Linux x64 and arm64 glibc builds and anything with no platform, and refuses the rest', () => {
    const ships = (entry) => shipsOn(entry);
    assert.deepEqual(
      [
        ships({}),
        ships({ os: '[linux]', cpu: '[x64]', libc: '[glibc]' }),
        ships({ os: '[linux]', cpu: '[arm64]', libc: '[glibc]' }),
        ships({ os: "['!win32']" }),
        ships({ os: '[linux]', cpu: '[arm64]', libc: '[musl]' }),
        ships({ os: '[win32]', cpu: '[x64]' }),
        ships({ os: '[darwin]' }),
        ships({ os: '[linux]', cpu: '[arm]' }),
      ],
      [true, true, true, true, false, false, false, false],
    );
  });

  it('lists the production packages reachable through the loadable builds, not the dev ones, links or other platforms', () => {
    assert.deepEqual(shippedIds(lock), ['img-linux-x64@1.0.0', 'img@1.0.0', 'perl-tool@2.0.0', 'shared@3.0.0']);
  });
});

describe('what the Dockerfile installs', () => {
  it('reads the Immich CLI pin', () => {
    assert.deepEqual(imageInstalls('FROM x\nARG IMMICH_CLI_VERSION=3.3.5\nRUN y\n'), ['@immich/cli@3.3.5']);
  });

  it('refuses a Dockerfile with no pin', () => {
    assert.throws(() => imageInstalls('FROM x\nARG OTHER=1\n'), /IMMICH_CLI_VERSION/);
  });
});

describe('licence and home page of a package.json', () => {
  it('reads a string, an old object and a list, and falls back to the repository for the home page', () => {
    assert.deepEqual([licenseOf({ license: 'MIT' }), licenseOf({ license: { type: 'ISC' } }), licenseOf({ licenses: [{ type: 'MIT' }, 'ISC'] }), licenseOf({})], ['MIT', 'ISC', 'MIT OR ISC', 'UNKNOWN']);
    assert.equal(homepageOf({ homepage: 'https://a.example' }), 'https://a.example');
    assert.equal(homepageOf({ repository: { url: 'git+https://github.com/o/r.git' } }), 'https://github.com/o/r');
    assert.equal(homepageOf({}), '');
  });
});

describe('render', () => {
  const map = {
    'zod@4.6.7': { license: 'MIT', homepage: 'https://zod.dev' },
    'a|b@1.0.0': { license: 'MIT', homepage: '' },
    '@immich/sdk@3.3.5': { license: 'GNU Affero General Public License version 3', homepage: 'https://immich.app' },
    '@img/sharp-libvips-linux-x64@1.3.4': { license: 'LGPL-3.0-or-later', homepage: 'https://sharp.example' },
    'semver@7.7.2': { license: 'ISC', homepage: '' },
    'semver@5.7.2': { license: 'ISC', homepage: '' },
  };
  const ids = Object.keys(map);
  const rows = rowsOf(ids, map);
  const text = render(rows);

  it('sorts rows by name, then version, and gives a package the map lacks no row', () => {
    assert.deepEqual(
      rows.map((r) => `${r.name}@${r.version}`),
      ['@img/sharp-libvips-linux-x64@1.3.4', '@immich/sdk@3.3.5', 'a|b@1.0.0', 'semver@5.7.2', 'semver@7.7.2', 'zod@4.6.7'],
    );
    assert.deepEqual(missingFrom([...ids, 'new@1.0.0'], map), ['new@1.0.0']);
  });

  it('lists every copyleft package first, the LGPL native build with the AGPL one, then every package in one table row each', () => {
    const copyleft = text.slice(text.indexOf('## Packages under a copyleft licence'), text.indexOf('## Production dependencies'));
    assert.match(copyleft, /\| @immich\/sdk \| 3\.3\.5 \| GNU Affero General Public License version 3 \| https:\/\/immich\.app \|/);
    assert.match(copyleft, /\| @img\/sharp-libvips-linux-x64 \| 1\.3\.4 \| LGPL-3\.0-or-later \|/);
    assert.doesNotMatch(copyleft, /zod/);
    assert.match(text, /\| zod \| 4\.6\.7 \| MIT \| https:\/\/zod\.dev \|/);
    assert.match(text, /6 packages\./);
  });

  it('escapes a pipe in a cell and ends with one newline', () => {
    assert.match(text, /\| a\\\|b \| 1\.0\.0 \| MIT \| {2}\|/);
    assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'));
  });

  it('says so when no package is under a copyleft licence', () => {
    assert.match(render(rowsOf(['zod@4.6.7'], map)), /## Packages under a copyleft licence\n\nNone\./);
  });

  it('holds no machine-specific path', () => {
    assert.doesNotMatch(text, /[A-Za-z]:\\|\/Users\/|\/home\//);
  });
});

describe('THIRD-PARTY-NOTICES.md of this checkout', () => {
  const ids = shippedFrom(root);
  const map = readMap(root);

  it('has a licence entry for every package the image ships (run `node scripts/third-party.mjs --refresh` after a dependency change)', () => {
    assert.deepEqual(missingFrom(ids, map), []);
  });

  it('keeps no licence entry for a package that is not shipped', () => {
    const shipped = new Set(ids);
    assert.deepEqual(Object.keys(map).filter((id) => !shipped.has(id)), []);
  });

  it('is what the lockfile and the licence map give now', () => {
    assert.equal(current(root), generate(root));
  });

  it('lists the Linux x64 and arm64 builds of sharp, libvips, argon2 and Next, and no Windows or macOS build', () => {
    for (const id of ids.filter((i) => /^@(?:img\/sharp|next\/swc|node-rs\/argon2)-/.test(i))) {
      assert.match(id, /linux-(?:x64|arm64)(?:-gnu)?@/, id);
    }
    for (const id of ['@img/sharp-libvips-linux-x64@1.3.4', '@img/sharp-libvips-linux-arm64@1.3.4']) {
      assert.ok(ids.includes(id), `${id} is shipped`);
    }
    assert.ok(ids.some((i) => i.startsWith('@next/swc-linux-x64-gnu@')) && ids.some((i) => i.startsWith('@node-rs/argon2-linux-arm64-gnu@')));
    assert.ok(ids.some((i) => i.startsWith('@immich/sdk@')));
  });

  it('has a licence entry for the Immich CLI at the version the Dockerfile pins (change the pin, then run --refresh)', () => {
    const [cli] = imageInstalls(readFileSync(path.join(root, 'Dockerfile'), 'utf8'));
    assert.ok(ids.includes(cli), cli);
    assert.notEqual(map[cli]?.license, undefined, cli);
    assert.ok(current(root).includes(`| @immich/cli | ${cli.split('@').at(-1)} |`), cli);
  });

  it('lists the Immich CLI once even though the lockfile and the Dockerfile both name it, with every package it depends on and a licence for each (D74)', () => {
    assert.equal(new Set(ids).size, ids.length, 'a package is listed twice');
    const [cli] = imageInstalls(readFileSync(path.join(root, 'Dockerfile'), 'utf8'));
    assert.equal(ids.filter((id) => id === cli).length, 1);
    for (const id of immichClosure(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'))) {
      assert.ok(ids.includes(id), `${id} is shipped with the CLI`);
      assert.notEqual(map[id]?.license, undefined, id);
    }
  });

  it('says the worker ships the Immich CLI, and no longer that its dependencies are outside the list', () => {
    const text = current(root);
    assert.match(text, /`@immich\/cli`, a dependency of the worker/);
    assert.ok(!text.includes('The packages `@immich/cli` itself depends on, which'));
  });

  it('puts the AGPL package and the LGPL libvips builds in the copyleft table', () => {
    const text = current(root);
    const copyleft = text.slice(text.indexOf('## Packages under a copyleft licence'), text.indexOf('## Production dependencies'));
    assert.match(copyleft, /\| @immich\/sdk \| [^|]+ \| GNU Affero General Public License version 3 \|/);
    assert.match(copyleft, /\| @img\/sharp-libvips-linux-x64 \| [^|]+ \| LGPL-3\.0-or-later \|/);
    assert.match(copyleft, /\| @img\/sharp-libvips-linux-arm64 \| [^|]+ \| LGPL-3\.0-or-later \|/);
  });

  it('agrees with the package.json of every shipped package this machine installed', () => {
    for (const id of ids) {
      const at = id.lastIndexOf('@');
      const pkg = installedPackage(root, id.slice(0, at), id.slice(at + 1));
      if (pkg !== undefined) assert.equal(map[id].license, licenseOf(pkg), id);
    }
  });
});

describe('the licence of the project itself', () => {
  const read = (file) => readFileSync(path.join(root, file), 'utf8');

  it('is MIT, held by Thomas Southcott', () => {
    assert.ok(read('LICENSE').startsWith('MIT License\n\nCopyright (c) 2026 Thomas Southcott\n'));
  });

  it('is named MIT by the root package and the four workspace packages', () => {
    for (const file of ['package.json', 'apps/web/package.json', 'apps/worker/package.json', 'apps/desktop/package.json', 'packages/core/package.json']) {
      assert.equal(JSON.parse(read(file)).license, 'MIT', file);
    }
  });

  it('is not credited to a made-up organisation in any open-source document, template or the README', () => {
    const templates = readdirSync(path.join(root, '.github', 'ISSUE_TEMPLATE')).map((f) => `.github/ISSUE_TEMPLATE/${f}`);
    const files = ['LICENSE', 'README.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md', 'CHANGELOG.md', 'THIRD-PARTY-NOTICES.md', 'docs/architecture.md', '.github/pull_request_template.md', ...templates];
    // The GitHub organisation's name inside an address is allowed (it spells `hotdog-Studio`, with a hyphen); a holder, author or contact is not.
    for (const file of files) assert.doesNotMatch(read(file), /hotdog[ .]?studio/i, file);
  });
});

describe('the programs tools:fetch downloads (W3-fetch, D75): the notices say what they are, who built them and where their source is', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'scripts', 'tools-manifest.json'), 'utf8'));
  const tools = Object.entries(manifest.platforms['win32-x64'].tools);
  const notices = current(root);
  const section = notices.slice(notices.indexOf('## Programs that'), notices.indexOf('## The desktop app (Windows x64)'));

  it('has a section with one row per fetched program: name, version, licence, who built the binary, where the source is, whether a build folder carries it', () => {
    assert.ok(section.length > 200, 'THIRD-PARTY-NOTICES.md has no section for the fetched programs');
    for (const [name, tool] of tools) {
      const row = section.split('\n').find((l) => l.startsWith(`| ${name} (`));
      assert.ok(row, `no row for ${name}`);
      const cells = row.split(' | ').map((c) => c.replace(/^\| /, '').replace(/ \|$/, ''));
      assert.equal(cells[1], tool.version, name);
      assert.equal(cells[2], tool.licence, name);
      assert.ok(cells[3].includes(tool.builtBy.name), `${name}: built by ${cells[3]}`);
      assert.equal(cells[4], tool.sourceUrl, name);
      assert.equal(cells[5], tool.ships ? 'yes' : 'no (tests only)', name);
    }
  });

  it('says the builds of ffmpeg and Hugin are GPL, that ffmpeg is a third party\u2019s build, and that AIM runs each as a separate program', () => {
    assert.match(section, /ffmpeg[^|]*\|[^|]*\|\s*GPL-3\.0\s*\|[^|]*gyan\.dev \(a third party\)/);
    assert.match(section, /Hugin[^\n]*GPL|GPL[^\n]*Hugin/);
    assert.match(section, /separate program/);
    assert.match(section, /vendor\/tools/);
    assert.match(section, /build:app/);
  });

  it('draws no legal conclusion (it names no compliance, permission or obligation as settled) and leaves the release obligations to the packaging release', () => {
    assert.doesNotMatch(section, /\b(?:complies|compliant|permitted|is allowed|may be distributed|no obligation)\b/i);
    assert.match(section, /packaging release/);
  });

  it('does not say an administrative install registers nothing, and says Hugin is run by an installer that can run steps of its own', () => {
    assert.doesNotMatch(section, /registers? nothing|no registration/i);
    assert.match(section, /steps of its own with the user's rights/);
    assert.match(section, /what the mode writes outside that folder is not known/);
  });

  it('is generated from the manifest, with no machine-specific path', () => {
    assert.equal(fetchedToolsSection(manifest, 'win32-x64').join('\n').trim(), section.trim());
    assert.doesNotMatch(section, /[A-Za-z]:\\|\/Users\/|\/home\//);
  });

  it('is left out of render() when there are no tools (the section is generate()\u2019s, from the manifest)', () => {
    assert.doesNotMatch(render([]), /Programs that/);
  });
});

describe('the desktop app\'s section (design 6.10, Task 221): Electron, Node and every bundled program', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'scripts', 'tools-manifest.json'), 'utf8'));
  const desktop = JSON.parse(readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8'));
  const notices = current(root);
  const section = notices.slice(notices.indexOf('## The desktop app (Windows x64)'), notices.indexOf('## Not in the list'));
  const rowOf = (name) => section.split('\n').find((l) => l.startsWith(`| ${name}`));
  const cellsOf = (row) => row.split(' | ').map((c) => c.replace(/^\| /, '').replace(/ \|$/, ''));

  it('is in THIRD-PARTY-NOTICES.md, before "Not in the list", and says the file is inside the app', () => {
    assert.ok(section.length > 300, 'THIRD-PARTY-NOTICES.md has no section for the desktop app');
    assert.match(section, /resources\/THIRD-PARTY-NOTICES\.md/);
  });

  it('lists Electron at the version the desktop package pins, with Chromium\'s licence file and its own as the app keeps them', () => {
    const cells = cellsOf(rowOf('Electron'));
    assert.equal(cells[1], electronVersionOf(desktop));
    assert.equal(cells[1], '45.3.4');
    assert.ok(cells[2].startsWith(`${ELECTRON_LICENCE};`) && cells[2].includes('Chromium'), cells[2]);
    assert.ok(cells[3].includes('LICENSE.electron.txt') && cells[3].includes('LICENSES.chromium.html'), cells[3]);
    assert.equal(cells[5], `https://github.com/electron/electron/tree/v${cells[1]}`);
  });

  it('keeps the licence it names for Electron the one of the installed package', () => {
    const installed = installedPackage(root, 'electron', electronVersionOf(desktop));
    if (installed !== undefined) assert.equal(ELECTRON_LICENCE, licenseOf(installed));
  });

  it('lists Node at the manifest\'s version, with its LICENSE in resources/aim/node/', () => {
    const node = manifest.platforms['win32-x64'].node;
    const cells = cellsOf(rowOf('Node.js'));
    assert.equal(cells[1], node.version);
    assert.ok(cells[2].startsWith(node.licence), cells[2]);
    assert.ok(cells[3].includes('resources/aim/node/LICENSE'), cells[3]);
    assert.equal(cells[5], node.sourceUrl);
  });

  it('lists ExifTool at the version of the exiftool-vendored.exe package the lockfile pins (the version the installer\'s components page names), under the terms the package\'s LICENSE gives', () => {
    const version = exiftoolVersionOf(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'));
    assert.match(version ?? '', /^\d+\.\d+\.\d+$/);
    const cells = cellsOf(rowOf('ExifTool'));
    assert.equal(cells[1], version);
    assert.ok(cells[2].startsWith('the same terms as Perl itself'), cells[2]);
    assert.ok(cells[3].includes('resources/aim/worker/node_modules/exiftool-vendored.exe/LICENSE'), cells[3]);
    assert.ok(cells[4].includes('Phil Harvey') && cells[4].includes('Oliver Betz') && cells[4].includes('Strawberry Perl'), cells[4]);
    assert.ok(cells[4].includes('"Strawberry Perl" section of the same `LICENSE`') && cells[4].includes('Licenses_Strawberry_Perl.zip'), cells[4]);
    assert.doesNotMatch(cells[4], /not carried/, 'the package carries Strawberry Perl\'s licence: the row must not say it does not');
    const licenceFile = path.join(root, 'node_modules', '.pnpm', `exiftool-vendored.exe@${version}`, 'node_modules', 'exiftool-vendored.exe', 'LICENSE');
    if (existsSync(licenceFile)) {
      const licence = readFileSync(licenceFile, 'utf8');
      assert.match(licence, /under the same\s+terms as Perl itself/);
      assert.match(licence, /Windows packaging of ExifTool/);
      assert.match(licence, /^# Strawberry Perl$/m);
      assert.ok(existsSync(path.join(path.dirname(licenceFile), 'bin', 'exiftool_files', 'Licenses_Strawberry_Perl.zip')), 'the zip the row names is in the package');
    }
    assert.equal(exiftoolVersionOf('no such package'), undefined);
  });

  it('lists every program the build folder ships, by name, version, licence and source, and none that it does not', () => {
    const tools = Object.entries(manifest.platforms['win32-x64'].tools);
    const shipped = tools.filter(([, tool]) => tool.ships);
    assert.ok(shipped.length >= 5, 'the manifest ships the programs this test expects');
    for (const [name, tool] of shipped) {
      const cells = cellsOf(rowOf(`${name} (`));
      assert.equal(cells[1], tool.version, name);
      assert.equal(cells[2], tool.licence, name);
      assert.equal(cells[5], tool.sourceUrl, name);
      for (const provided of tool.provides) assert.ok(cells[0].includes(provided), `${name} provides ${provided}`);
    }
    for (const [name] of tools.filter(([, tool]) => !tool.ships)) assert.equal(rowOf(`${name} (`), undefined, `${name} is not shipped and is not listed`);
  });

  it('says plainly where a shipped program\'s licence text is not carried, draws no legal conclusion, and holds no machine path', () => {
    assert.match(section, /not carried in the app \(the source has it\)/);
    assert.doesNotMatch(section, /\b(?:complies|compliant|permitted|is allowed|may be distributed|no obligation)\b/i);
    assert.doesNotMatch(section, /[A-Za-z]:\|\/Users\/|\/home\//);
  });

  it('is generated from the manifest and the desktop package, and left out of render() when none is given', () => {
    const lockfile = readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
    assert.equal(desktopAppSection(manifest, electronVersionOf(desktop), 'win32-x64', exiftoolVersionOf(lockfile)).join('\n').trim(), section.trim());
    assert.doesNotMatch(render([]), /The desktop app/);
    assert.match(render([], [], ['## The desktop app (Windows x64)']), /## The desktop app \(Windows x64\)\n## Not in the list/);
  });
});

describe("Microsoft's Visual C++ runtime files that Hugin's installer carries (Task w3vcrt): the notices name them, say whose they are and where their licence is", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'scripts', 'tools-manifest.json'), 'utf8'));
  const { runtime } = manifest.platforms['win32-x64'].tools.hugin;
  const borrowed = manifest.platforms['win32-x64'].tools.dnglab.runtime;
  const notices = current(root);
  const fetched = notices.slice(notices.indexOf('## Programs that'), notices.indexOf('## The desktop app (Windows x64)'));
  const app = notices.slice(notices.indexOf('## The desktop app (Windows x64)'), notices.indexOf('## Not in the list'));

  it('the fetched-programs section says which files they are, that they are Microsoft\'s and not the Hugin project\'s, that Hugin\'s installer carries them, and links Microsoft\'s licence page', () => {
    for (const file of runtime.files) assert.ok(fetched.includes(file), `${file} is not named`);
    assert.ok(fetched.includes(runtime.name));
    assert.ok(fetched.includes(runtime.licenceUrl));
    assert.match(fetched, /Microsoft's, not the Hugin project's/);
    assert.match(fetched, /Hugin's own installer/);
    assert.match(fetched, /beside Hugin's programs/);
    assert.match(fetched, /Hugin's own installer carries them \(the Hugin project merges Microsoft's merge modules into its MSI; Jenkins build 16 unpacked it on 2026-11-26, on the Jenkins agent only, and the fetch found all four in a folder System64 of the unpacked image\);/, 'says what was seen, where and when, and not more');
    assert.doesNotMatch(fetched, /very probably|has not been looked at/, 'no longer says that the installer was not looked at');
    assert.doesNotMatch(fetched, /is built to carry them/);
    assert.equal(runtime.licenceUrl, 'https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/');
  });

  it('the desktop app\'s table has a row for them: the files, Microsoft as the builder, the licence page as the licence text, and no source claimed', () => {
    const row = app.split('\n').find((l) => l.startsWith(`| ${runtime.name} (`));
    assert.ok(row, 'no row for the runtime');
    for (const file of runtime.files) assert.ok(row.includes(file), file);
    assert.ok(row.includes(runtime.licenceUrl));
    assert.match(row, /\| Microsoft \(carried by Hugin's installer\) \|/);
    assert.match(row, /not carried in the app \(licence page: /);
  });

  it('names the second place too: dnglab\'s folder holds vcruntime140.dll, the SAME file Hugin\'s installer carries, copied from Hugin\'s folder at the end of tools:fetch', () => {
    assert.deepEqual(borrowed.files, ['vcruntime140.dll']);
    assert.equal(borrowed.fromTool, 'hugin');
    assert.match(fetched, /vcruntime140\.dll, is also placed beside Dnglab's program \(the same file, copied from Hugin's folder at the end of `corepack pnpm tools:fetch`, because dnglab\.exe imports it\)/);
    const row = app.split('\n').find((l) => l.startsWith(`| ${runtime.name} (`));
    assert.match(row, /\(vcruntime140\.dll, vcruntime140_1\.dll, msvcp140\.dll, vcomp140\.dll in Hugin's bin; vcruntime140\.dll in Dnglab's folder; /);
  });

  it('names the third place: beside each native module of the worker or the web that imports them (the web\'s password module), copied by build:app from Hugin\'s folder', () => {
    assert.match(fetched, /`corepack pnpm build:app` also copies any of them that a native module \(a \.node file\) of the worker or the web imports beside that module \(the same files, copied from Hugin's folder; read on 2026-11-26, the web's password module, the binding of @node-rs\/argon2, imports two of them\)/);
    const row = app.split('\n').find((l) => l.startsWith(`| ${runtime.name} (`));
    assert.match(row, /; any of them beside a native module of the worker or the web that imports it, today the web's password module\)/);
  });

  it('draws no legal conclusion about them', () => {
    for (const section of [fetched, app]) assert.doesNotMatch(section, /\b(?:complies|compliant|permitted|is allowed|may be distributed|no obligation|redistributable under)\b/i);
  });
});
