// Tests for scripts/list-files.mjs: the checkout's files from git when there is a `.git`, from a directory walk when there is not (the
// `git archive` tree `preflight:linux` runs test:scripts in), and that the two check scripts run in such a tree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { after, describe, it } from 'node:test';
import { git } from './git.mjs';
import { listFiles, walkFiles } from './list-files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const temp = mkdtempSync(path.join(tmpdir(), 'aim-list-files-'));
after(() => rmSync(temp, { recursive: true, force: true }));

function put(root, files) {
  for (const f of files) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), 'x\n');
  }
}

describe('walkFiles', () => {
  it('lists files with posix paths, sorted, and leaves out what .gitignore keeps out of a checkout', () => {
    const root = path.join(temp, 'walk');
    put(root, [
      'a.ts', 'b/c.ts', 'b/d/e.mjs',
      'node_modules/p/index.js', 'apps/web/node_modules/q.js', '.git/HEAD', 'results/r.json', 'coverage/lcov.info', 'apps/web/.next/x.js',
      'config/aim.db', 'e2e/config/x', 'apps/web/cypress/screenshots/s.png', 'test/fixtures/cards/basic/IMG.JPG', '.superpowers/sdd/x.md',
    ]);
    assert.deepEqual(walkFiles(root), ['a.ts', 'b/c.ts', 'b/d/e.mjs']);
  });
});

describe('listFiles', () => {
  it('walks a tree with no .git, and asks git when there is one (an untracked file is not listed)', () => {
    const plain = path.join(temp, 'plain');
    put(plain, ['one.ts', 'dir/two.ts']);
    assert.deepEqual(listFiles(plain), ['dir/two.ts', 'one.ts']);

    const repo = path.join(temp, 'repo');
    put(repo, ['tracked.ts', 'untracked.ts']);
    git(repo, ['init', '-q']);
    git(repo, ['add', 'tracked.ts']);
    assert.deepEqual(listFiles(repo), ['tracked.ts']);
  });
});

describe('a git archive tree (no .git), as preflight:linux has it', { skip: !existsSync(path.join(ROOT, '.git')) }, () => {
  const extracted = path.join(temp, 'archive');
  const tarball = path.join(temp, 'head.tar');

  it('lists the files git tracks, and both check scripts pass in it', { timeout: 120_000 }, () => {
    mkdirSync(extracted);
    const tar = git(ROOT, ['archive', '--format=tar', '-o', tarball, 'HEAD']);
    assert.equal(tar, '');
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- tar from the system PATH (bsdtar on Windows 10 and later, GNU tar elsewhere)
    const untar = spawnSync('tar', ['-xf', 'head.tar', '-C', 'archive'], { cwd: temp, encoding: 'utf8' }); // NOSONAR S4036: tooling test, tar on the developer's PATH; relative names because GNU tar reads `C:` as a host
    assert.equal(untar.status, 0, untar.stderr);
    assert.equal(existsSync(path.join(extracted, '.git')), false);

    // Same files as git has at HEAD, apart from the directories the walk leaves out by design.
    const walked = new Set(listFiles(extracted));
    const tracked = git(ROOT, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'])
      .split('\0')
      .filter((f) => f !== '' && !f.startsWith('test/fixtures/') && !f.startsWith('.claude/') && !f.startsWith('.superpowers/'));
    assert.deepEqual(tracked.filter((f) => !walked.has(f)), []);
    assert.ok(walked.has('scripts/check-rulings.mjs'));

    for (const script of ['check-rulings.mjs', 'check-state-fetches.mjs']) {
      const r = spawnSync(process.execPath, [path.join(extracted, 'scripts', script)], { cwd: extracted, encoding: 'utf8' });
      assert.equal(r.status, 0, `${script} in the archive tree: ${r.stdout}${r.stderr}`);
    }
  });
});
