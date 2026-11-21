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
  const index = path.join(temp, 'head.index');

  /**
   * HEAD's tree written into `extracted` by git itself (a temporary index, so the checkout's own index and working tree are not read), not by
   * `git archive | tar`: on Windows the `tar` a plain PATH finds first is System32's bsdtar, which reads a UTF-8 file name (the em dash of the
   * spec's) in the console's code page, while Git Bash's PATH finds Git's own GNU tar. The files come out as the archive has them: the
   * repository's `.gitattributes` (`eol=lf`) decides their line endings, and there is no `.git`.
   */
  function checkoutHead() {
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(ROOT, ['read-tree', `--index-output=${index}`, 'HEAD']);
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- git on the developer's or the agent's PATH; a tooling test
    const out = spawnSync('git', ['-C', ROOT, 'checkout-index', '--all', '--force', `--prefix=${extracted}/`], { env, encoding: 'utf8' }); // NOSONAR S4036: tooling test
    assert.equal(out.status, 0, out.stderr);
  }

  it('lists the files git tracks, and both check scripts pass in it', { timeout: 120_000 }, () => {
    mkdirSync(extracted);
    checkoutHead();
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
