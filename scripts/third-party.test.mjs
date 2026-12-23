// Tests for scripts/third-party.mjs, and the check itself over this checkout: THIRD-PARTY-NOTICES.md covers every package the image ships,
// Linux x64 and arm64 builds included. Run with `node --test scripts/third-party.test.mjs` (`corepack pnpm test:scripts`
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
  exiftoolPerlVersionOf,
  exiftoolVersionOf,
  fetchedToolsSection,
  generate,
  homepageOf,
  imageInstalls,
  installedPackage,
  licenseOf,
  linuxDesktopAppSection,
  linuxFetchedToolsSection,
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
      assert.equal(version, '13.59.3');
      const cells = cellsOf(rowOf('ExifTool'));
      assert.ok(cells[0].includes('exiftool-vendored.pl') && !cells[0].includes('exiftool-vendored.exe'), cells[0]);
      assert.equal(cells[1], version);
      assert.ok(cells[2].startsWith('the same terms as Perl itself'), cells[2]);
      assert.ok(cells[3].includes('`resources/aim/worker/node_modules/exiftool-vendored.pl/LICENSE`'), cells[3]);
      assert.ok(cells[4].includes('Phil Harvey'), cells[4]);
      assert.equal(exiftoolPerlVersionOf('no such package'), undefined);
      assert.equal(exiftoolPerlVersionOf('  exiftool-vendored.exe@1.2.3:\n'), undefined, 'the Windows package is not this one');
    });

    it('lists every program the Linux build ships, and none it does not; a set that keeps copyright files says where each lies, the rest say the source has the text', () => {
      const shipped = tools.filter(([, tool]) => tool.ships);
      assert.ok(shipped.length > 0);
      for (const [name, tool] of shipped) {
        const cells = cellsOf(rowOf(`${name} (`));
        assert.equal(cells[1], tool.version, name);
        assert.equal(cells[2], tool.licence, name);
        assert.equal(cells[5], tool.sourceUrl, name);
        for (const provided of tool.provides) assert.ok(cells[0].includes(provided), `${name} provides ${provided}`);
        const licenceFile = (tool.files ?? []).map((f) => f.to).find((to) => /^(?:license|copying)/i.test(path.posix.basename(to)));
        if (licenceFile !== undefined) {
          assert.ok(cells[3].includes(`resources/aim/tools/linux-<arch>/${name}/${licenceFile}`), `${name}: ${cells[3]}`);
        } else if (tool.keepCopyright) {
          assert.ok(cells[3].includes('usr/share/doc/<package>/copyright') && cells[3].includes(`resources/aim/tools/linux-<arch>/${name}/`), `${name}: ${cells[3]}`);
        } else {
          assert.equal(cells[3], 'not carried in the app (the source has it)', name);
        }
      }
      for (const [name] of tools.filter(([, tool]) => !tool.ships)) assert.equal(rowOf(`${name} (`), undefined, `${name} is not shipped and is not listed`);
    });

    it('names the licence file ffmpeg keeps (LICENSE.txt) with its place in the app, and a tool that keeps none still reads "not carried"', () => {
      assert.ok(tools.find(([name]) => name === 'ffmpeg')[1].files.some((f) => f.to === 'LICENSE.txt'), 'the Linux ffmpeg keeps LICENSE.txt');
      assert.equal(cellsOf(rowOf('ffmpeg ('))[3], '`resources/aim/tools/linux-<arch>/ffmpeg/LICENSE.txt`');
      assert.equal(cellsOf(rowOf('rclone ('))[3], 'not carried in the app (the source has it)');
      assert.equal(cellsOf(rowOf('dnglab ('))[3], 'not carried in the app (the source has it)');
    });

    it('takes a kept file whose name is a licence (LICENSE or COPYING, any case, any folder) as the licence text, before the copyright files of a set, and no other file', () => {
      const cellOf = (change) => {
        const changed = copy();
        for (const key of KEYS) change(changed.platforms[key].tools);
        const row = linuxDesktopAppSection(changed, '1.0.0', undefined).find((line) => line.startsWith('| rclone ('));
        return cellsOf(row)[3];
      };
      const keeps = (...names) => (tools) => (tools.rclone.files = names.map((to) => ({ from: `x/${to}`, to })));
      assert.equal(cellOf(keeps('rclone', 'doc/copying.md')), '`resources/aim/tools/linux-<arch>/rclone/doc/copying.md`');
      assert.equal(cellOf(keeps('rclone', 'Licence-of-things.txt', 'COPYING')), '`resources/aim/tools/linux-<arch>/rclone/COPYING`');
      assert.equal(cellOf(keeps('rclone', 'NOTICE', 'README')), 'not carried in the app (the source has it)', 'a notice or a readme is no licence file');
      assert.match(cellOf((tools) => { tools.rclone.files = [{ from: 'x/LICENSE', to: 'LICENSE' }]; tools.rclone.keepCopyright = true; }), /^`resources\/aim\/tools\/linux-<arch>\/rclone\/LICENSE`/);
      assert.match(cellOf((tools) => { tools.rclone.keepCopyright = true; }), /^each package's `usr\/share\/doc\/<package>\/copyright` in/);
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
