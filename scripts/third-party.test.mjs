// Tests for scripts/third-party.mjs, and the check itself over this checkout: THIRD-PARTY-NOTICES.md covers every package the image ships,
// Linux x64 and arm64 builds included. Run with `node --test scripts/third-party.test.mjs` (`corepack pnpm test:scripts`
// runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  BUNDLED_MAP,
  BUNDLED_TITLE,
  ELECTRON_LICENCE,
  baseId,
  buildShellBundle,
  bundledIdsOfMetafile,
  bundledInfoOf,
  bundledSection,
  current,
  desktopAppSection,
  electronVersionOf,
  exiftoolPerlVersionOf,
  exiftoolVersionOf,
  fetchedToolsSection,
  generate,
  homepageOf,
  imageInstalls,
  installedPackage,
  licenceFileOf,
  licenseOf,
  linuxDesktopAppSection,
  linuxFetchedToolsSection,
  missingFrom,
  normalHomepage,
  parseLockfile,
  readBundledMap,
  readMap,
  render,
  rowsOf,
  shippedFrom,
  shippedIds,
  shipsOn,
} from './third-party.mjs';
import { immichClosure } from './lane-tools.mjs';
import { IMAGE_LICENCE_FILES } from './image-licences.mjs';
import { licenceTextPaths } from './tools-manifest.mjs';

const root = path.resolve(import.meta.dirname, '..');
/** Where the Windows sections end and the Linux ones begin in THIRD-PARTY-NOTICES.md. */
const LINUX_FETCHED_TITLE = '## Programs that `corepack pnpm tools:fetch` downloads (Linux x64 and arm64)';
const LINUX_APP_TITLE = '## The desktop app (Linux x64 and arm64)';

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

  it('lists the Immich CLI once even though the lockfile and the Dockerfile both name it, with every package it depends on and a licence for each', () => {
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
  const SITE_NAME = /hotdog[ .]?studio/i;
  const PRODUCT_PAGE_LINE = 'Product page, with screenshots: [hotdog.studio/projects/aim](https://hotdog.studio/projects/aim).';

  // The site's name must never stand as the holder of the licence, an author or a contact. One thing is allowed: the readme's link to
  // the product page, as the whole of a line of its own, once. It is an address and names no holder, author or contact. The name
  // anywhere else in the readme (another line, another address of the site, the same address inside a sentence, a second copy of the
  // line) and anywhere in any other file still fails.
  /** Whether `text`, the content of `file`, names the site where it must not. @returns {boolean} */
  const namesTheSite = (file, text) => {
    if (file !== 'README.md') return SITE_NAME.test(text);
    const lines = text.split('\n');
    const others = lines.filter((line) => line !== PRODUCT_PAGE_LINE);
    return lines.length - others.length > 1 || SITE_NAME.test(others.join('\n'));
  };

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
    for (const file of files) assert.equal(namesTheSite(file, read(file)), false, file);
  });

  it('lets the readme link to the product page once, and nothing else name the site', () => {
    const holder = 'Copyright (c) 2026 hotdog.studio';
    const readme = (...lines) => lines.join('\n');
    assert.equal(namesTheSite('README.md', readme('# AIM', '', PRODUCT_PAGE_LINE, '', '## Platforms')), false);
    assert.equal(namesTheSite('README.md', readme(PRODUCT_PAGE_LINE, holder)), true);
    assert.equal(namesTheSite('README.md', readme(`${PRODUCT_PAGE_LINE} ${holder}`)), true, 'a holder\'s words after the line, on the same line, still name the site');
    assert.equal(namesTheSite('README.md', readme(PRODUCT_PAGE_LINE, '', PRODUCT_PAGE_LINE)), true);
    assert.equal(namesTheSite('README.md', readme('[hotdog.studio/projects/other](https://hotdog.studio/projects/other).')), true);
    assert.equal(namesTheSite('README.md', readme(`See the ${PRODUCT_PAGE_LINE}`)), true);
    assert.equal(namesTheSite('LICENSE', readme(PRODUCT_PAGE_LINE)), true);
  });
});

describe('the programs tools:fetch downloads: the notices say what they are, who built them and where their source is', () => {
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

describe('the desktop app\'s section: Electron, Node and every bundled program', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'scripts', 'tools-manifest.json'), 'utf8'));
  const desktop = JSON.parse(readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8'));
  const notices = current(root);
  const section = notices.slice(notices.indexOf('## The desktop app (Windows x64)'), notices.indexOf(LINUX_FETCHED_TITLE));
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

  it('names, for each shipped program, the path of every licence text the manifest lists in the app, in the manifest\'s order', () => {
    const shipped = Object.entries(manifest.platforms['win32-x64'].tools).filter(([, tool]) => tool.ships);
    assert.ok(shipped.length >= 5, 'the manifest ships the programs this test expects');
    for (const [name, tool] of shipped) {
      const paths = licenceTextPaths(tool);
      assert.ok(paths.length > 0, `${name} lists a licence text in the manifest`);
      assert.equal(cellsOf(rowOf(`${name} (`))[3], paths.map((p) => `\`resources/aim/tools/win32-x64/${name}/${p}\``).join(', '), name);
    }
  });

  it('names both texts of Hugin\'s doc folder, and ffmpeg\'s two', () => {
    assert.equal(cellsOf(rowOf('hugin ('))[3], '`resources/aim/tools/win32-x64/hugin/doc/hugin/COPYING.txt`, `resources/aim/tools/win32-x64/hugin/doc/panotools/COPYING`');
    assert.equal(cellsOf(rowOf('ffmpeg ('))[3], '`resources/aim/tools/win32-x64/ffmpeg/COPYING.GPLv3`, `resources/aim/tools/win32-x64/ffmpeg/LICENSE.md`');
    assert.equal(cellsOf(rowOf('rclone ('))[3], '`resources/aim/tools/win32-x64/rclone/COPYING`');
  });

  it('never says a shipped program\'s licence text is not carried, whatever the manifest holds, and refuses a shipped program the manifest gives no text', () => {
    assert.doesNotMatch(notices, /not carried in the app \(the source has it\)/);
    const bare = globalThis.structuredClone(manifest);
    delete bare.platforms['win32-x64'].tools.rclone.licenceFiles;
    assert.throws(() => desktopAppSection(bare, electronVersionOf(desktop), 'win32-x64'), /rclone/);
    bare.platforms['win32-x64'].tools.rclone.licenceFiles = [{ kept: 'COPYING' }];
    assert.doesNotThrow(() => desktopAppSection(bare, electronVersionOf(desktop), 'win32-x64'));
  });

  it('gives the Microsoft runtime row its own words, a licence page and no file of the app', () => {
    const cells = cellsOf(section.split('\n').find((l) => l.startsWith('| Microsoft Visual C++ Runtime')));
    assert.equal(cells[3], `not carried in the app (licence page: ${manifest.platforms['win32-x64'].tools.hugin.runtime.licenceUrl})`);
  });

  it('draws no legal conclusion about the texts, and holds no machine path', () => {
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

describe("the Linux app's notices: the programs the Linux build fetches, and what the Linux desktop app carries", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'scripts', 'tools-manifest.json'), 'utf8'));
  const desktop = JSON.parse(readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8'));
  const lockfile = readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  const notices = current(root);
  const { structuredClone } = globalThis;
  const KEYS = ['linux-x64', 'linux-arm64'];
  const cellsOf = (row) => row.split(' | ').map((c) => c.replace(/^\| /, '').replace(/ \|$/, ''));
  const rowsIn = (text) => text.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| ---'));
  const fetched = notices.slice(notices.indexOf(LINUX_FETCHED_TITLE), notices.indexOf(LINUX_APP_TITLE));
  const app = notices.slice(notices.indexOf(LINUX_APP_TITLE), notices.indexOf('## Not in the list'));
  const tools = Object.entries(manifest.platforms['linux-x64'].tools);
  /** A copy of the manifest for a test to break. */
  const copy = () => structuredClone(manifest);

  it('puts the two Linux sections after the Windows ones and before "Not in the list", the Windows text unchanged (the Windows tests slice it)', () => {
    const at = [
      '## Programs that `corepack pnpm tools:fetch` downloads (Windows x64)',
      '## The desktop app (Windows x64)',
      LINUX_FETCHED_TITLE,
      LINUX_APP_TITLE,
      '## Not in the list',
    ].map((title) => notices.indexOf(title));
    assert.ok(at.every((place) => place > 0), at.join(', '));
    assert.deepEqual(at, at.toSorted((a, b) => a - b), 'in this order');
    assert.equal(new Set(at).size, 5);
  });

  describe('the programs the Linux build fetches', () => {
    it('has one row per program of the x64 key (the arm64 key has the same cells): name with what it provides, version, licence, who built the binary, the source, whether the app carries it', () => {
      assert.ok(fetched.length > 200, 'THIRD-PARTY-NOTICES.md has no Linux section for the fetched programs');
      assert.ok(tools.length > 0);
      for (const [name, tool] of tools) {
        const row = fetched.split('\n').find((l) => l.startsWith(`| ${name} (`));
        assert.ok(row, `no row for ${name}`);
        const cells = cellsOf(row);
        assert.equal(cells[0], `${name} (${tool.provides.join(', ')})`);
        assert.equal(cells[1], tool.version, name);
        assert.equal(cells[2], tool.licence, name);
        assert.ok(cells[3].includes(tool.builtBy.name), `${name}: built by ${cells[3]}`);
        assert.equal(cells[4], tool.sourceUrl, name);
        assert.equal(cells[5], tool.ships ? 'yes' : 'no (tests only)', name);
      }
      assert.equal(rowsIn(fetched).length, tools.length + 1, 'the head and one row per program, no more');
    });

    it('says in facts what a set of packages is: Ubuntu\'s or Debian\'s, pinned by snapshot URL and SHA-256, unpacked with dpkg-deb -x, each package keeping its own copyright file, a linked doc folder meaning the other package\'s licence', () => {
      assert.match(fetched, /packages, each pinned by its snapshot URL and SHA-256/);
      assert.match(fetched, /dpkg-deb -x/);
      assert.match(fetched, /no package script runs/);
      assert.match(fetched, /`usr\/share\/doc\/<package>\/copyright`/);
      assert.match(fetched, /link to another package's has no copyright file of its own, and its licence is that package's/);
      assert.match(fetched, /separate program/);
      assert.match(fetched, /vendor\/tools/);
    });

    describe('names the sets of packages and the GPL programs from the manifest, not from a fixed list', () => {
      const listIn = (text, pattern) => {
        const list = pattern.exec(text)?.[1];
        assert.ok(list !== undefined, `${pattern} is in the prose`);
        return list.split(/, | and /);
      };
      const SETS = /^The programs that are sets of packages \(([^)]*)\) are Ubuntu's or Debian's packages/m;
      const GPL = /The licence cells of ([^\n]*?) name the GPL\b/;
      const prose = (lines) => lines.filter((line) => !line.startsWith('|')).join('\n');
      const withExtra = (extra) => {
        const more = copy();
        for (const key of KEYS) more.platforms[key].tools.zzset = { ...more.platforms[key].tools.hugin, licence: extra, provides: ['zzset'] };
        return more;
      };

      it('names every tool of kind deb-set of the Linux key, and every tool whose licence names the GPL and not only the LGPL', () => {
        const sets = tools.filter(([, tool]) => tool.kind === 'deb-set').map(([name]) => name);
        const gpl = tools.filter(([, tool]) => tool.licence.replaceAll('LGPL', '').includes('GPL')).map(([name]) => name);
        assert.ok(sets.includes('gphoto2') && sets.includes('perl') && sets.includes('hugin'), sets.join(', '));
        assert.ok(gpl.includes('ffmpeg') && gpl.includes('gphoto2') && gpl.includes('perl') && !gpl.includes('dnglab'), gpl.join(', '));
        assert.deepEqual(listIn(fetched, SETS), sets);
        assert.deepEqual(listIn(fetched, GPL), gpl);
      });

      it('follows the manifest: a set added with a GPL licence is named in both, and one with an LGPL licence in the first only', () => {
        const gplText = prose(linuxFetchedToolsSection(withExtra('GPL-2.0-only')));
        assert.ok(listIn(gplText, SETS).includes('zzset') && listIn(gplText, GPL).includes('zzset'));
        const lgplText = prose(linuxFetchedToolsSection(withExtra('LGPL-2.1')));
        assert.ok(listIn(lgplText, SETS).includes('zzset') && !listIn(lgplText, GPL).includes('zzset'));
      });
    });

    it('has none of the Windows text (the installer, Microsoft\'s runtime), draws no legal conclusion and leaves the release to the packaging release', () => {
      assert.doesNotMatch(fetched, /msiexec|MSI\b|Microsoft|vcruntime|\.exe\b|gyan\.dev|Windows/);
      assert.doesNotMatch(fetched, /\b(?:complies|compliant|permitted|is allowed|may be distributed|no obligation)\b/i);
      assert.match(fetched, /packaging release/);
      assert.doesNotMatch(fetched, /[A-Za-z]:\\|\/Users\/|\/home\//);
    });

    it('is generated from the manifest, and left out of render() when none is given', () => {
      assert.equal(linuxFetchedToolsSection(manifest).join('\n').trim(), fetched.trim());
      assert.doesNotMatch(render([]), /Linux x64 and arm64\)/);
      assert.match(render([], [], [], ['## a Linux section']), /## a Linux section\n## Not in the list/);
    });

    it('refuses a manifest whose arm64 row differs from the x64 row in any cell, naming the program and the cell', () => {
      const cases = [
        [(t) => (t.ffmpeg.version = '1'), /ffmpeg.*Version/],
        [(t) => (t.rclone.licence = 'GPL-3.0'), /rclone.*Licence/],
        [(t) => (t.restic.builtBy = { ...t.restic.builtBy, name: 'someone' }), /restic.*Binary built by/],
        [(t) => (t.dnglab.sourceUrl = 'https://example.org/other'), /dnglab.*Source code/],
        [(t) => (t.hugin.ships = false), /hugin.*In a build folder/],
        [(t) => (t.hugin.provides = ['enfuse']), /hugin.*Program/],
      ];
      for (const [change, message] of cases) {
        const broken = copy();
        change(broken.platforms['linux-arm64'].tools);
        assert.throws(() => linuxFetchedToolsSection(broken), message);
      }
    });

    it('refuses a manifest whose two Linux keys do not hold the same programs', () => {
      const fewer = copy();
      delete fewer.platforms['linux-arm64'].tools.restic;
      assert.throws(() => linuxFetchedToolsSection(fewer), /restic.*linux-x64.*linux-arm64/);
      const more = copy();
      more.platforms['linux-arm64'].tools.extra = more.platforms['linux-arm64'].tools.restic;
      assert.throws(() => linuxFetchedToolsSection(more), /extra.*linux-arm64.*linux-x64/);
      const none = copy();
      delete none.platforms['linux-x64'];
      assert.throws(() => linuxFetchedToolsSection(none), /linux-x64/);
    });
  });

  describe('the Linux desktop app', () => {
    const rowOf = (name) => app.split('\n').find((l) => l.startsWith(`| ${name}`));

    it('says the file is inside the app, that the table is the x64 and arm64 apps\' alike, and names no installer', () => {
      assert.ok(app.length > 300, 'THIRD-PARTY-NOTICES.md has no section for the Linux desktop app');
      assert.match(app, /resources\/THIRD-PARTY-NOTICES\.md/);
      assert.doesNotMatch(app, /NSIS|installer|\.exe\b|Windows/);
      assert.doesNotMatch(app, /\b(?:complies|compliant|permitted|is allowed|may be distributed|no obligation)\b/i);
    });

    it('lists Electron at the version the desktop package pins, with the two licence files beside the program aim', () => {
      const cells = cellsOf(rowOf('Electron'));
      assert.equal(cells[1], electronVersionOf(desktop));
      assert.ok(cells[2].startsWith(`${ELECTRON_LICENCE};`) && cells[2].includes('Chromium'), cells[2]);
      assert.ok(cells[3].includes('LICENSE.electron.txt') && cells[3].includes('LICENSES.chromium.html') && cells[3].includes('beside `aim`'), cells[3]);
      assert.equal(cells[5], `https://github.com/electron/electron/tree/v${cells[1]}`);
    });

    it('lists AIM\'s Node at the manifest\'s version, with its LICENSE in resources/aim/node/', () => {
      const node = manifest.platforms['linux-x64'].node;
      const cells = cellsOf(rowOf('Node.js'));
      assert.equal(cells[1], node.version);
      assert.ok(cells[2].startsWith(node.licence), cells[2]);
      assert.ok(cells[3].includes('resources/aim/node/LICENSE'), cells[3]);
      assert.equal(cells[5], node.sourceUrl);
    });

    it('lists ExifTool as the Linux app runs it: the exiftool-vendored.pl package at the lockfile\'s version, under the terms of Perl itself', () => {
      const version = exiftoolPerlVersionOf(lockfile);
      assert.match(version ?? '', /^\d+\.\d+\.\d+$/);
      const cells = cellsOf(rowOf('ExifTool'));
      assert.ok(cells[0].includes('exiftool-vendored.pl') && !cells[0].includes('exiftool-vendored.exe'), cells[0]);
      assert.equal(cells[1], version);
      assert.ok(cells[2].startsWith('the same terms as Perl itself'), cells[2]);
      assert.ok(cells[3].includes('`resources/aim/worker/node_modules/exiftool-vendored.pl/LICENSE`'), cells[3]);
      assert.ok(cells[4].includes('Phil Harvey'), cells[4]);
      assert.equal(exiftoolPerlVersionOf('no such package'), undefined);
      assert.equal(exiftoolPerlVersionOf('  exiftool-vendored.exe@1.2.3:\n'), undefined, 'the Windows package is not this one');
    });

    it('lists every program the Linux build ships, and none it does not; each cell names the text paths the manifest lists, and a set names its copyright files and the common licence texts', () => {
      const shipped = tools.filter(([, tool]) => tool.ships);
      assert.ok(shipped.length > 0);
      for (const [name, tool] of shipped) {
        const cells = cellsOf(rowOf(`${name} (`));
        assert.equal(cells[1], tool.version, name);
        assert.equal(cells[2], tool.licence, name);
        assert.equal(cells[5], tool.sourceUrl, name);
        for (const provided of tool.provides) assert.ok(cells[0].includes(provided), `${name} provides ${provided}`);
        const paths = licenceTextPaths(tool);
        assert.ok(paths.length > 0, `${name} lists a licence text in the manifest`);
        if (tool.kind === 'deb-set') {
          assert.ok(cells[3].includes('usr/share/doc/<package>/copyright') && cells[3].includes(`resources/aim/tools/linux-<arch>/${name}/`), `${name}: ${cells[3]}`);
          for (const place of paths) assert.ok(cells[3].includes(`\`${place}/\``), `${name} names ${place}: ${cells[3]}`);
        } else {
          assert.equal(cells[3], paths.map((place) => `\`resources/aim/tools/linux-<arch>/${name}/${place}\``).join(', '), name);
        }
      }
      for (const [name] of tools.filter(([, tool]) => !tool.ships)) assert.equal(rowOf(`${name} (`), undefined, `${name} is not shipped and is not listed`);
    });

    it('names the text each program keeps or downloads (ffmpeg, rclone, restic, dnglab), and for each set its copyright files and usr/share/common-licenses', () => {
      assert.equal(cellsOf(rowOf('ffmpeg ('))[3], '`resources/aim/tools/linux-<arch>/ffmpeg/LICENSE.txt`');
      assert.equal(cellsOf(rowOf('rclone ('))[3], '`resources/aim/tools/linux-<arch>/rclone/COPYING`');
      assert.equal(cellsOf(rowOf('restic ('))[3], '`resources/aim/tools/linux-<arch>/restic/LICENSE`');
      assert.equal(cellsOf(rowOf('dnglab ('))[3], '`resources/aim/tools/linux-<arch>/dnglab/LICENSE`');
      for (const name of ['hugin', 'gphoto2', 'perl']) {
        const cell = cellsOf(rowOf(`${name} (`))[3];
        assert.ok(cell.includes('usr/share/common-licenses'), `${name}: ${cell}`);
        assert.ok(cell.includes('a package whose doc folder is a link has none of its own'), `${name}: ${cell}`);
      }
    });

    it('says nowhere that a shipped program\'s licence text is not carried', () => {
      assert.doesNotMatch(app, /not carried in the app/);
    });

    it('builds a cell from the manifest, never from a file name: a kept or downloaded text is named by its path, in manifest order, and a program with none is refused', () => {
      const cellOf = (change) => {
        const changed = copy();
        for (const key of KEYS) change(changed.platforms[key].tools);
        const row = linuxDesktopAppSection(changed, '1.0.0', undefined).find((line) => line.startsWith('| rclone ('));
        return cellsOf(row)[3];
      };
      assert.equal(cellOf((tools) => { tools.rclone.licenceFiles = [{ kept: 'COPYING' }]; tools.rclone.files.push({ from: 'x/NOTICE', to: 'NOTICE' }); tools.rclone.licenceFiles.push({ kept: 'NOTICE' }); }), '`resources/aim/tools/linux-<arch>/rclone/COPYING`, `resources/aim/tools/linux-<arch>/rclone/NOTICE`');
      assert.equal(cellOf((tools) => { tools.rclone.licenceFiles = [{ url: 'https://example.invalid/x', sha256: 'a'.repeat(64), size: 10, to: 'doc/terms.txt', readOn: '2026-12-29' }]; }), '`resources/aim/tools/linux-<arch>/rclone/doc/terms.txt`');
      assert.throws(() => cellOf((tools) => { delete tools.rclone.licenceFiles; }), /rclone/);
      assert.throws(() => cellOf((tools) => { tools.rclone.licenceFiles = []; }), /rclone/);
      const noCopyright = copy();
      for (const key of KEYS) noCopyright.platforms[key].tools.hugin.keepCopyright = false;
      assert.throws(() => linuxDesktopAppSection(noCopyright, '1.0.0', undefined), /hugin/, 'a set that keeps no copyright files has nothing to name');
    });

    it('gives the AppImage\'s own runtime one row, with the facts its own --appimage-version and --appimage-help print, and no row for a Windows runtime', () => {
      const rows = rowsIn(app).filter((row) => /AppImage|runtime/i.test(cellsOf(row)[0]));
      assert.equal(rows.length, 1, 'one row, for the runtime that starts both AppImages');
      assert.deepEqual(cellsOf(rows[0]), [
        'AppImage runtime (type2, static; the start of each AppImage file)',
        'dd6cebe (the same commit for x64 and arm64)',
        'MIT; it contains musl libc, libfuse (LGPL 2.1), squashfuse, libzstd and zlib, each under its own licence',
        "none among the app's files (the runtime is outside them): `--appimage-help` on the AppImage lists each part's licence with its link",
        "the AppImage project, in electron-builder's toolset appimage 1.0.3",
        'https://github.com/AppImage/type2-runtime/tree/dd6cebe',
      ]);
      for (const row of rowsIn(app)) assert.doesNotMatch(cellsOf(row)[0], /Microsoft/i, row);
    });

    it('names the toolset the packager is set to use for the runtime, so a change of the pin is a change of the row', () => {
      const config = readFileSync(path.join(root, 'apps', 'desktop', 'electron-builder.config.mjs'), 'utf8');
      assert.match(config, /toolsets: \{ appimage: '1\.0\.3' \}/);
      const row = rowsIn(app).find((line) => line.startsWith('| AppImage runtime'));
      assert.ok(row.includes('toolset appimage 1.0.3'), 'the row names the same toolset version as the packager\'s configuration');
    });

    it('puts the runtime row after the Electron row and before the programs the app\'s server folder carries, in the same table', () => {
      const order = rowsIn(app).map((row) => cellsOf(row)[0]);
      assert.ok(order[1].startsWith('Electron, with Chromium'), order[1]);
      assert.ok(order[2].startsWith('AppImage runtime'), order[2]);
      assert.ok(order[3].startsWith("Node.js (AIM's own"), order[3]);
    });

    it('is the same for both architectures: the row is in the one table the x64 and the arm64 app share, and no cell of the licence, builder and source names an architecture', () => {
      const row = rowsIn(app).find((line) => line.startsWith('| AppImage runtime'));
      assert.match(app.slice(0, app.indexOf(row)), /The table is the same for the x64 and the arm64 app/);
      assert.doesNotMatch(cellsOf(row).slice(2).join(' '), /x64|arm64|x86_64|aarch64/);
    });

    it('is generated from the manifest, the desktop package and the lockfile, with no machine path, and left out of render() when none is given', () => {
      assert.equal(linuxDesktopAppSection(manifest, electronVersionOf(desktop), exiftoolPerlVersionOf(lockfile)).join('\n').trim(), app.trim());
      assert.doesNotMatch(app, /[A-Za-z]:\\|\/Users\/|\/home\//);
      assert.doesNotMatch(render([]), /Linux x64 and arm64\)/);
    });

    it('refuses an arm64 Node that differs from the x64 one, naming the cell, and a manifest with no Linux Node', () => {
      const broken = copy();
      broken.platforms['linux-arm64'].node.version = '1.0.0';
      assert.throws(() => linuxDesktopAppSection(broken, '1.0.0', '1.0.0'), /Node\.js.*Version/);
      const none = copy();
      delete none.platforms['linux-x64'].node;
      assert.throws(() => linuxDesktopAppSection(none, '1.0.0', '1.0.0'), /linux-x64/);
    });

    it('leaves the ExifTool row out when the lockfile has no such package (the Windows row does the same)', () => {
      assert.equal(linuxDesktopAppSection(manifest, '1.0.0', undefined).some((line) => line.startsWith('| ExifTool')), false);
    });
  });
});

describe("Microsoft's Visual C++ runtime files that Hugin's installer carries: the notices name them, say whose they are and where their licence is", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'scripts', 'tools-manifest.json'), 'utf8'));
  const { runtime } = manifest.platforms['win32-x64'].tools.hugin;
  const borrowed = manifest.platforms['win32-x64'].tools.dnglab.runtime;
  const notices = current(root);
  const fetched = notices.slice(notices.indexOf('## Programs that'), notices.indexOf('## The desktop app (Windows x64)'));
  const app = notices.slice(notices.indexOf('## The desktop app (Windows x64)'), notices.indexOf(LINUX_FETCHED_TITLE));

  it('the fetched-programs section says which files they are, that they are Microsoft\'s and not the Hugin project\'s, that Hugin\'s installer carries them, and links Microsoft\'s licence page', () => {
    for (const file of runtime.files) assert.ok(fetched.includes(file), `${file} is not named`);
    assert.ok(fetched.includes(runtime.name));
    assert.ok(fetched.includes(runtime.licenceUrl));
    assert.match(fetched, /Microsoft's, not the Hugin project's/);
    assert.match(fetched, /Hugin's own installer/);
    assert.match(fetched, /beside Hugin's programs/);
    assert.match(fetched, /Hugin's own installer carries them \(the Hugin project merges Microsoft's merge modules into its MSI; it was unpacked on 2026-11-26, on the Jenkins agent only, and the fetch found all four in a folder System64 of the unpacked image\);/, 'says what was seen, where and when, and not more');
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

describe('the packages bundled into the desktop shell: what the bundler\'s metafile says', () => {
  const store = '../../node_modules/.pnpm';
  const input = (dir, name, file = 'index.js') => `${store}/${dir}/node_modules/${name}/${file}`;

  it('gives each package once, as name@version, sorted, whatever the number of its files', () => {
    const metafile = {
      outputs: {
        'dist/main.cjs': {
          inputs: {
            'src/main.ts': {},
            [input('semver@7.7.4', 'semver')]: {},
            [input('semver@7.7.4', 'semver', 'functions/parse.js')]: {},
            [input('ms@2.1.3', 'ms')]: {},
          },
        },
      },
    };
    assert.deepEqual(bundledIdsOfMetafile(metafile), ['ms@2.1.3', 'semver@7.7.4']);
  });

  it('reads a scoped name, and cuts the peer suffix pnpm adds to a folder name', () => {
    const metafile = {
      outputs: {
        'dist/main.cjs': { inputs: { [input('@scope+pkg@1.2.3', '@scope/pkg')]: {}, [input('debug@4.4.3_supports-color@8.1.1', 'debug')]: {} } },
      },
    };
    assert.deepEqual(bundledIdsOfMetafile(metafile), ['@scope/pkg@1.2.3', 'debug@4.4.3']);
  });

  it('counts every output of the build, and leaves out the shell\'s own files, a workspace package and a path that is not in the store', () => {
    const metafile = {
      outputs: {
        'dist/main.cjs': { inputs: { 'src/entry.ts': {}, '../../packages/core/src/platform.ts': {}, '../../node_modules/loose/index.js': {} } },
        'dist/preload.cjs': { inputs: { [input('tiny@1.0.0', 'tiny')]: {} } },
      },
    };
    assert.deepEqual(bundledIdsOfMetafile(metafile), ['tiny@1.0.0']);
  });

  it('reads a Windows path the same way', () => {
    const metafile = { outputs: { 'dist/main.cjs': { inputs: { '..\\..\\node_modules\\.pnpm\\ms@2.1.3\\node_modules\\ms\\index.js': {} } } } };
    assert.deepEqual(bundledIdsOfMetafile(metafile), ['ms@2.1.3']);
  });
});

describe('the licence file and the home page of a bundled package', () => {
  const folders = [];
  const folderWith = (files) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-licence-'));
    folders.push(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
    return dir;
  };
  after(() => {
    for (const dir of folders) rmSync(dir, { recursive: true, force: true });
  });

  it('finds LICENSE, license.md, LICENCE-MIT and COPYING in any case, and gives the text with LF line ends', () => {
    for (const name of ['LICENSE', 'license', 'license.md', 'LICENCE', 'LICENSE-MIT', 'LICENSE.txt', 'COPYING', 'Copying.txt']) {
      assert.deepEqual(licenceFileOf(folderWith({ [name]: 'The text\r\nof it.\r\n', 'package.json': '{}' })), { file: name, text: 'The text\nof it.' }, name);
    }
  });

  it('takes the first by name when there are several, and ignores a file that only starts like a licence', () => {
    assert.equal(licenceFileOf(folderWith({ 'LICENSE-MIT': 'mit', LICENSE: 'plain', 'licensee.js': 'x', 'license-checker.json': 'x' }))?.file, 'LICENSE');
    assert.equal(licenceFileOf(folderWith({ 'licensee.js': 'x', 'README.md': 'x' })), undefined);
  });

  it('says there is none for a package with no such file', () => {
    assert.equal(licenceFileOf(folderWith({ 'package.json': '{}' })), undefined);
  });

  it('writes the home page as an https link: a given home page as it is, a repository in any of the forms npm accepts as the project\'s page', () => {
    assert.equal(normalHomepage({ homepage: 'https://lodash.com/' }), 'https://lodash.com/');
    assert.equal(normalHomepage({ repository: 'sindresorhus/has-flag' }), 'https://github.com/sindresorhus/has-flag');
    assert.equal(normalHomepage({ repository: 'github:owner/repo' }), 'https://github.com/owner/repo');
    assert.equal(normalHomepage({ repository: 'git@github.com:jprichardson/node-jsonfile.git' }), 'https://github.com/jprichardson/node-jsonfile');
    assert.equal(normalHomepage({ repository: { url: 'git+ssh://git@github.com/isaacs/sax-js.git' } }), 'https://github.com/isaacs/sax-js');
    assert.equal(normalHomepage({ repository: { url: 'git://github.com/visionmedia/debug.git' } }), 'https://github.com/visionmedia/debug');
    assert.equal(normalHomepage({ repository: { url: 'git+https://github.com/o/r.git' } }), 'https://github.com/o/r');
    assert.equal(normalHomepage({}), '');
    assert.equal(normalHomepage({ repository: 'not a repository' }), '');
  });

  it('refuses a package that this machine did not install, naming it', () => {
    assert.throws(() => bundledInfoOf(root, 'no-such-package@1.0.0'), /no-such-package@1\.0\.0.*install/);
  });
});

describe('the notices section for the packages bundled into the desktop shell', () => {
  const map = {
    'zeta@2.0.0': { license: 'ISC', homepage: 'https://zeta.example', text: 'Zeta licence text' },
    'alpha@1.0.0': { license: 'MIT', homepage: 'https://alpha.example', text: 'Alpha licence text\n\nSecond paragraph' },
    'alpha@0.9.0': { license: 'MIT', homepage: '', text: 'Older alpha text' },
    'tick@1.0.0': { license: 'MIT', homepage: 'https://tick.example', text: 'Text with ``` inside\n````\nand more' },
    'bare@1.0.0': { license: 'MIT', homepage: 'https://bare.example', text: null },
  };
  const lines = bundledSection(map);
  const text = lines.join('\n');

  it('is a section of its own that says it is in both apps and where the bundle is', () => {
    assert.equal(lines[0], BUNDLED_TITLE);
    assert.equal(BUNDLED_TITLE, "## Packages bundled into the desktop app's shell (Windows and Linux)");
    assert.match(text, /in the Windows app and in the Linux AppImage alike/);
    assert.match(text, /5 packages\./);
    assert.match(text, /resources\/THIRD-PARTY-NOTICES\.md/);
  });

  it('has one row for each, sorted by name and version, in the style of the production table', () => {
    const rows = lines.filter((line) => line.startsWith('| ') && !line.startsWith('| Package') && !line.startsWith('| ---'));
    assert.deepEqual(rows, [
      '| alpha | 0.9.0 | MIT |  |',
      '| alpha | 1.0.0 | MIT | https://alpha.example |',
      '| bare | 1.0.0 | MIT | https://bare.example |',
      '| tick | 1.0.0 | MIT | https://tick.example |',
      '| zeta | 2.0.0 | ISC | https://zeta.example |',
    ]);
    assert.ok(lines.includes('| Package | Version | Licence | Home page |'));
  });

  it('gives each text in full, in a fence that no line of the text can close', () => {
    assert.match(text, /#### alpha 1\.0\.0 \(MIT\)\n\n```text\nAlpha licence text\n\nSecond paragraph\n```\n/);
    assert.match(text, /#### tick 1\.0\.0 \(MIT\)\n\n`````text\nText with ``` inside\n````\nand more\n`````\n/);
    assert.ok(text.indexOf('#### alpha 0.9.0') < text.indexOf('#### alpha 1.0.0') && text.indexOf('#### alpha 1.0.0') < text.indexOf('#### zeta 2.0.0'));
  });

  it('says so, and gives the licence the package declares, for a package that carries no licence file', () => {
    assert.match(text, /#### bare 1\.0\.0 \(MIT\)\n\nThe package carries no licence file; its package\.json declares the licence MIT\.\n/);
  });

  it('is left out of render() when none is given, and put after the production table when given', () => {
    assert.doesNotMatch(render([]), /Packages bundled into/);
    const rendered = render([], [], [], [], lines);
    assert.ok(rendered.indexOf('## Production dependencies') < rendered.indexOf(BUNDLED_TITLE) && rendered.indexOf(BUNDLED_TITLE) < rendered.indexOf('## Not in the list'));
  });
});

describe('THIRD-PARTY-NOTICES.md and the desktop shell\'s bundle of this checkout', () => {
  const map = readBundledMap(root);
  const notices = current(root);
  const start = notices.indexOf(BUNDLED_TITLE);
  // A licence text may hold a line that starts with `## `, so the section ends at the next section's own title.
  const section = notices.slice(start, notices.indexOf('## Programs that', start));
  let outDir;
  let built;

  before(() => {
    outDir = mkdtempSync(path.join(tmpdir(), 'aim-shell-bundle-'));
    built = buildShellBundle(root, outDir);
  });
  after(() => rmSync(outDir, { recursive: true, force: true }));

  it('lists exactly the packages a real build of the shell bundles (run `node scripts/third-party.mjs --refresh` after a change)', () => {
    assert.deepEqual(Object.keys(map).toSorted(), bundledIdsOfMetafile(built.metafile));
  });

  it('bundles the updater and everything it needs, and leaves only Electron\'s own module to be found at run time', () => {
    assert.ok(bundledIdsOfMetafile(built.metafile).some((id) => id.startsWith('electron-updater@')));
    assert.doesNotMatch(built.main, /require\("electron-updater[^"]*"\)/);
    assert.match(built.main, /require\("electron"\)/);
    assert.doesNotMatch(built.main, /require\("(?:builder-util-runtime|fs-extra|js-yaml|semver|lazy-val|sax)"\)/);
  });

  it('is in the notices, as the generator gives it', () => {
    assert.ok(start > 0, 'the section is in the notices');
    assert.equal(section.trim(), bundledSection(map).join('\n').trim());
  });

  it('has a row for each package, with the version and licence its installed package.json declares', () => {
    for (const [id, info] of Object.entries(map)) {
      const [name, version] = [id.slice(0, id.lastIndexOf('@')), id.slice(id.lastIndexOf('@') + 1)];
      assert.ok(section.includes(`| ${name} | ${version} | ${info.license} |`), id);
      const installed = installedPackage(root, name, version);
      if (installed !== undefined) assert.equal(info.license, licenseOf(installed), id);
    }
  });

  it('carries the licence text of each package as its installed package holds it', () => {
    for (const [id, info] of Object.entries(map)) {
      assert.ok(info.text === null || section.includes(info.text), id);
      const [name, version] = [id.slice(0, id.lastIndexOf('@')), id.slice(id.lastIndexOf('@') + 1)];
      if (installedPackage(root, name, version) !== undefined) assert.deepEqual(bundledInfoOf(root, id), info, id);
    }
  });

  it('says it is in both apps and gives a text, or the lack of a file, for every package', () => {
    assert.match(section, /in the Windows app and in the Linux AppImage alike/);
    assert.ok(Object.values(map).every((info) => info.text === null || info.text.length > 100));
    assert.ok(Object.values(map).some((info) => info.text !== null));
  });

  it('keeps the committed list in one file, which the generator reads', () => {
    assert.equal(BUNDLED_MAP, 'scripts/third-party-bundled.json');
    assert.ok(existsSync(path.join(root, BUNDLED_MAP)));
  });
});

describe('the notices\' line for the programs the image installs: where each licence text lies in the image', () => {
  const notices = current(root);
  const start = notices.indexOf('## Not in the list');
  const line = notices.slice(start, notices.indexOf('## Bundled assets', start)).replaceAll('\n  ', ' ');

  it('names /app, /usr/share/doc and /usr/share/common-licenses, and the three programs\' own folders', () => {
    assert.match(line, /- The programs the image installs: .*\/usr\/share\/doc\/<package>\/copyright/);
    assert.ok(line.includes('`/usr/share/common-licenses`'), line);
    assert.ok(line.includes('`/usr/share/doc/<name>/`') && line.includes('rclone\'s, restic\'s and dnglab\'s'), line);
    assert.ok(line.includes('AIM\'s own `LICENSE`') && line.includes('`/app`'), line);
  });

  it('covers every path the image smoke checks: each lies in one of the three places the line names', () => {
    const places = ['/app/', '/usr/share/doc/', '/usr/share/common-licenses/'];
    for (const file of IMAGE_LICENCE_FILES) assert.ok(places.some((place) => file.startsWith(place)), `${file} is in none of ${places.join(', ')}`);
    for (const place of places) assert.ok(IMAGE_LICENCE_FILES.some((file) => file.startsWith(place)), `no checked file lies in ${place}`);
  });

  it('is generated by render() and draws no legal conclusion', () => {
    assert.match(render([]), /- The programs the image installs: .*\n.*\n.*\/app/);
    assert.doesNotMatch(line, /\b(?:complies|compliant|permitted|is allowed|may be distributed|no obligation)\b/i);
  });
});

describe('the docs say where each program\'s licence text lies, as the notices do', () => {
  const read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8');
  const deploy = read('docs', 'deploy.md');
  const sentence = 'Every program AIM ships carries its licence text.';

  it('deploy.md names the folder of the Windows app that holds each text and no longer says the texts are not carried', () => {
    assert.doesNotMatch(deploy, /not carried in the app/);
    assert.match(deploy, /Each program's licence text is in its own folder under `resources\\aim\\tools\\win32-x64\\`/);
  });

  it('deploy.md says a version bump re-reads each licence text, and how the fetch adds the texts to a folder fetched before and what --replace is for', () => {
    assert.match(deploy, /It downloads the licence text of ffmpeg, rclone, restic and dnglab beside the program/);
    assert.match(deploy, /Hugin's two texts come with its installer and have no URL of their own\. A downloaded text's URL names its program's version \(ffmpeg's, the commit of the source\), so a version bump reads each text again at its new URL and checks its `sha256` and `size` again; they change only when the text does\./);
    assert.match(deploy, /the texts the fetch downloads \(ffmpeg's, rclone's, restic's and dnglab's\) are added to it without a new download of the program, and the run says `<version>: already in place \(<folder>\); its licence texts were added`\. Hugin's two texts come with its installer, so a folder fetched before already holds them\. A folder that lacks a text its own download carries is refused like any other that is not what the manifest says: delete it and run the command again, or pass `--replace`\./);
    assert.match(deploy, /`--replace` is for a build that owns its folder/);
  });

  it('deploy.md tells where a new text\'s hash goes when rclone, restic or dnglab move to a new version', () => {
    for (const arg of ['RCLONE_LICENCE_SHA256', 'RESTIC_LICENCE_SHA256', 'DNGLAB_LICENCE_SHA256']) assert.ok(deploy.includes(`\`ARG ${arg}\``), arg);
    assert.equal(deploy.split("read the new text's hash at the new tag too").length - 1, 3, 'one bump paragraph each for rclone, restic and dnglab');
  });

  it('deploy.md says where the image keeps its texts, and versioning.md names the licenses label and annotation', () => {
    assert.match(deploy, /AIM's own `LICENSE` and `THIRD-PARTY-NOTICES\.md` are in `\/app`; rclone's, restic's and dnglab's texts are in `\/usr\/share\/doc\/<name>\/`/);
    const versioning = read('docs', 'versioning.md');
    assert.match(versioning, /`description`, `licenses` \(AIM's own licence, `MIT`; the image's notices name the rest\) and `version` annotations/);
    assert.match(versioning, /`org\.opencontainers\.image\.\{revision,version,source,licenses\}`/);
  });

  it('the README, the changelog and the release notes carry the one sentence, and the README no longer says the file leaves the image\'s programs out', () => {
    assert.match(read('CHANGELOG.md'), new RegExp(`\\*\\*${sentence.replaceAll('.', '\\.')}\\*\\*`));
    assert.ok(read('docs', 'release-notes', '1.20.md').includes(`**${sentence}**`));
    const readme = read('README.md');
    assert.doesNotMatch(readme, /which that file does not list/);
    assert.match(readme, /Each carries its licence text in the image, and `THIRD-PARTY-NOTICES\.md` says where each text lies\./);
    assert.match(readme, /has not been settled yet/);
  });
});
