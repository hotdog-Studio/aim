// Tests for scripts/third-party.mjs, and the check itself over this checkout: THIRD-PARTY-NOTICES.md is what the production dependency
// tree gives now (Task 176). Run with `node --test scripts/third-party.test.mjs` (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { current, generate, isPlatformBuild, render, rowsOf } from './third-party.mjs';

const REPORT = {
  MIT: [
    { name: 'zod', versions: ['4.6.7'], paths: ['/p/zod'], homepage: 'https://zod.dev' },
    { name: '@node-rs/argon2-win32-x64-msvc', versions: ['2.2.2'], paths: ['/p/argon2-win'], homepage: 'https://napi.rs' },
    { name: 'a|b', versions: ['1.0.0'], paths: ['/p/ab'] },
  ],
  'GNU Affero General Public License version 3': [{ name: '@immich/sdk', versions: ['3.3.5'], paths: ['/p/immich'], homepage: 'https://immich.app' }],
  ISC: [{ name: 'semver', versions: ['7.7.2', '5.7.2'], paths: ['/p/semver7', '/p/semver5'] }],
};
const PACKAGE_JSON = { '/p/argon2-win': { os: ['win32'], cpu: ['x64'] } };
const readPackage = (dir) => PACKAGE_JSON[dir] ?? {};
const rows = rowsOf(REPORT, readPackage);

describe('rowsOf', () => {
  it('leaves out a package built for one platform and sorts the rest by name, then version', () => {
    assert.deepEqual(
      rows.map((r) => `${r.name}@${r.version}`),
      ['@immich/sdk@3.3.5', 'a|b@1.0.0', 'semver@5.7.2', 'semver@7.7.2', 'zod@4.6.7'],
    );
  });

  it('keeps a package whose package.json cannot be read', () => {
    const unreadable = rowsOf({ MIT: [{ name: 'x', versions: ['1.0.0'], paths: ['/p/x'] }] }, () => undefined);
    assert.equal(unreadable.length, 1);
  });

  it('tells a platform build by its os or cpu field', () => {
    assert.deepEqual([isPlatformBuild({ os: ['linux'] }), isPlatformBuild({ cpu: ['arm64'] }), isPlatformBuild({}), isPlatformBuild(undefined)], [true, true, false, false]);
  });
});

describe('render', () => {
  const text = render(rows);

  it('lists the copyleft packages first, then every package, in one table row each', () => {
    const copyleft = text.slice(text.indexOf('## Packages under a copyleft licence'), text.indexOf('## Production dependencies'));
    assert.match(copyleft, /\| @immich\/sdk \| 3\.3\.5 \| GNU Affero General Public License version 3 \| https:\/\/immich\.app \|/);
    assert.doesNotMatch(copyleft, /zod/);
    assert.match(text, /\| zod \| 4\.6\.7 \| MIT \| https:\/\/zod\.dev \|/);
    assert.match(text, /5 packages\./);
  });

  it('escapes a pipe in a cell and ends with one newline', () => {
    assert.match(text, /\| a\\\|b \| 1\.0\.0 \| MIT \| {2}\|/);
    assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'));
  });

  it('says so when no package is under a copyleft licence', () => {
    assert.match(render(rowsOf({ MIT: REPORT.MIT.slice(0, 1) }, readPackage)), /## Packages under a copyleft licence\n\nNone\./);
  });

  it('holds no machine-specific path and names no organisation as the holder', () => {
    assert.doesNotMatch(text, /[A-Za-z]:\\|\/Users\/|\/home\//);
    assert.doesNotMatch(text, /hotdog/i);
  });
});

describe('THIRD-PARTY-NOTICES.md of this checkout', () => {
  const root = path.resolve(import.meta.dirname, '..');

  it('is what the production dependency tree gives now (run `node scripts/third-party.mjs` after a dependency change)', () => {
    assert.equal(current(root), generate(root));
  });

  it('names the AGPL-3.0 package the worker imports', () => {
    assert.match(current(root), /\| @immich\/sdk \| [^|]+ \| GNU Affero General Public License version 3 \|/);
  });
});

describe('the licence of the project itself', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const read = (file) => readFileSync(path.join(root, file), 'utf8');

  it('is MIT, held by Thomas Southcott', () => {
    assert.ok(read('LICENSE').startsWith('MIT License\n\nCopyright (c) 2026 Thomas Southcott\n'));
  });

  it('is named MIT by the root package and the three workspace packages', () => {
    for (const file of ['package.json', 'apps/web/package.json', 'apps/worker/package.json', 'packages/core/package.json']) {
      assert.equal(JSON.parse(read(file)).license, 'MIT', file);
    }
  });

  it('is not credited to a made-up organisation in any open-source document', () => {
    for (const file of ['LICENSE', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md', 'CHANGELOG.md', 'THIRD-PARTY-NOTICES.md', 'docs/architecture.md']) {
      assert.doesNotMatch(read(file), /hotdog\.studio/i, file);
    }
  });
});
