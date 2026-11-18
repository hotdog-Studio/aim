// Tests for the Jenkins Release stage's decision (scripts/ci-release.mjs): the pure `decide` and
// `plan`, the runner driven through a recorded fake `run` (no git or docker needed), and the CLI
// against a real throwaway git repository for the paths that never reach docker. Run with
// `node --test scripts/ci-release.test.mjs` (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { decide, plan, release } from './ci-release.mjs';

const SCRIPT = join(import.meta.dirname, 'ci-release.mjs');
const TARGET = '127.0.0.1:5000/hotdogstudio/aim';
const SHA = 'abcdef12';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

// The cases the brief names: the branch, the version Jenkins built (minor 13 = package.json 1.13.0)
// and where the release tag stands (null: not there yet).
const CASES = {
  main: { branch: 'main', version: '1.13.0', tagCommit: null },
  sprint: { branch: 'sprint-13/pro-devices', version: '1.13.0', tagCommit: null },
  sprintRebuild: { branch: 'sprint-13/pro-devices', version: '1.13.2', tagCommit: HEAD },
  mainRebuild: { branch: 'main', version: '1.13.2', tagCommit: HEAD },
  oldSprint: { branch: 'sprint-12/x', version: '1.13.0', tagCommit: null },
  releaseBranch: { branch: 'release-1.9.1', version: '1.13.0', tagCommit: null },
  feature: { branch: 'feature/x', version: '1.13.0', tagCommit: null },
  taggedElsewhere: { branch: 'main', version: '1.13.0', tagCommit: OTHER },
};

const planOf = (c) => plan({ ...c, sha: SHA, headCommit: HEAD });
const imagesOf = (p) => p.steps.filter((s) => s.do === 'image').map((s) => s.tag);

// A recorded runner: answers the state queries, records every call as one string.
function fakeRunner({ tagCommit = null, base = '(none)', noTags = false } = {}) {
  const calls = [];
  const quiet = [];
  const run = (cmd, args, opts = {}) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (opts.quiet) quiet.push(line);
    if (line === 'git rev-parse -q --verify refs/tags/v1.13.0') {
      if (tagCommit === null) throw new Error('no such tag');
      return tagCommit;
    }
    if (line === 'git rev-parse v1.13.0^{commit}') return tagCommit;
    if (line === 'git rev-parse HEAD') return HEAD;
    if (line === 'bash scripts/ci-version.sh --base') return base;
    if (line.startsWith('git describe')) {
      if (noTags) throw new Error('fatal: No names found');
      return 'v1.12.3';
    }
    if (line.startsWith('git rev-list --max-parents=0')) return 'r00t\nr001';
    if (line.startsWith('git log')) return '- feat: a\n- fix: b';
    return '';
  };
  return { calls, quiet, run };
}

const envOf = (branch) => ({
  BRANCH_NAME: branch,
  VERSION: '1.13.0',
  SHA,
  TARGET,
  APP_IMAGE: 'aim',
});
const output = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l) };
};

describe('decide', () => {
  it('releases main whatever the minor', () => {
    assert.deepEqual(decide({ branch: 'main', version: '1.12.4' }), { release: true });
  });

  it('releases a sprint branch whose number is the package.json minor', () => {
    assert.deepEqual(decide({ branch: 'sprint-13/pro-devices', version: '1.13.0' }), {
      release: true,
    });
  });

  it('skips a sprint branch of another sprint and says which minor is current', () => {
    const d = decide({ branch: 'sprint-12/x', version: '1.13.0' });
    assert.equal(d.release, false);
    assert.match(d.reason, /sprint-12\/x/);
    assert.match(d.reason, /sprint 13/);
  });

  it('skips release-1.9.1, feature/x, a nested name, a leading zero and no branch at all', () => {
    for (const branch of [
      'release-1.9.1',
      'feature/x',
      'sprint-13/a/b',
      'sprint-013/x',
      'sprint-13/',
      'sprint-13',
      undefined,
      '',
    ]) {
      const d = decide({ branch, version: '1.13.0' });
      assert.equal(d.release, false, `${branch} must not release`);
      assert.match(d.reason, /main|sprint/, `${branch} must say why`);
    }
  });
});

describe('plan', () => {
  it('main: tag, :<sha8>, :<version> and :latest, in that order', () => {
    const p = planOf(CASES.main);
    assert.equal(p.kind, 'release');
    assert.deepEqual(p.steps, [
      { do: 'tag', name: 'v1.13.0' },
      { do: 'image', tag: SHA },
      { do: 'image', tag: '1.13.0' },
      { do: 'image', tag: 'latest' },
    ]);
  });

  it('a sprint branch: tag, :<sha8> and :<version>, and no :latest', () => {
    const p = planOf(CASES.sprint);
    assert.deepEqual(p.steps, [
      { do: 'tag', name: 'v1.13.0' },
      { do: 'image', tag: SHA },
      { do: 'image', tag: '1.13.0' },
    ]);
  });

  it('a tag already on HEAD is a rebuild: no new tag, the images pushed again', () => {
    assert.deepEqual(planOf(CASES.sprintRebuild).steps, [
      { do: 'image', tag: SHA },
      { do: 'image', tag: '1.13.2' },
    ]);
    assert.deepEqual(imagesOf(planOf(CASES.mainRebuild)), [SHA, '1.13.2', 'latest']);
  });

  it('a tag on another commit fails with exit 4 and pushes nothing', () => {
    const p = planOf(CASES.taggedElsewhere);
    assert.equal(p.kind, 'fail');
    assert.equal(p.code, 4);
    assert.match(p.reason, /v1\.13\.0 already exists on another commit/);
  });

  it('a skipped branch plans nothing and carries the reason', () => {
    for (const c of [CASES.oldSprint, CASES.releaseBranch, CASES.feature]) {
      const p = planOf(c);
      assert.equal(p.kind, 'skip');
      assert.ok(p.reason.includes(c.branch), p.reason);
    }
  });

  it('pushes :latest only for main, in every case', () => {
    const latestFor = [];
    for (const [name, c] of Object.entries(CASES)) {
      const p = planOf(c);
      const tags = p.kind === 'release' ? imagesOf(p) : [];
      if (tags.includes('latest')) latestFor.push(`${name}:${c.branch}`);
      // the other two tags are never dropped for a branch that releases
      if (p.kind === 'release') assert.deepEqual(tags.slice(0, 2), [SHA, c.version]);
    }
    assert.deepEqual(latestFor, ['main:main', 'mainRebuild:main']);
    // and a branch name that merely contains "main" is not main
    for (const branch of ['sprint-13/main', 'domain', 'main-2', 'feature/main']) {
      const p = planOf({ branch, version: '1.13.0', tagCommit: null });
      assert.ok(p.kind === 'skip' || !imagesOf(p).includes('latest'), branch);
    }
  });
});

describe('release (the runner, through a recorded fake)', () => {
  it('main creates the annotated tag, pushes it first, then its three image tags', () => {
    const { calls, run } = fakeRunner({ base: 'v1.12.3' });
    const { lines, log } = output();
    const code = release({ env: envOf('main'), run, log });
    assert.equal(code, 0);
    const tagAt = calls.findIndex(
      (c) => c.startsWith('git -c user.name=Jenkins') && c.includes(' tag -a v1.13.0 -m '),
    );
    const pushTagAt = calls.indexOf('git push origin refs/tags/v1.13.0');
    const pushes = calls.filter((c) => c.startsWith('docker push'));
    assert.ok(tagAt >= 0 && pushTagAt > tagAt, calls.join('\n'));
    assert.ok(calls.indexOf(`docker tag aim ${TARGET}:${SHA}`) > pushTagAt);
    assert.deepEqual(pushes, [
      `docker push ${TARGET}:${SHA}`,
      `docker push ${TARGET}:1.13.0`,
      `docker push ${TARGET}:latest`,
    ]);
    assert.match(lines.at(-1), /released v1\.13\.0 \(abcdef12\).*:latest/);
  });

  it('the tag message lists the commits since the base tag', () => {
    const { calls, run } = fakeRunner({ base: 'v1.12.3' });
    release({ env: envOf('main'), run, log: () => {} });
    assert.ok(calls.includes('git log --no-merges --format=- %s v1.12.3..HEAD'), calls.join('\n'));
    assert.ok(calls.some((c) => c.includes('aim v1.13.0\n\n- feat: a\n- fix: b')));
  });

  it("a sprint's first release counts from the newest tag of any sprint", () => {
    const { calls, run } = fakeRunner({ base: '(none)' });
    release({ env: envOf('sprint-13/pro-devices'), run, log: () => {} });
    assert.ok(calls.includes('git log --no-merges --format=- %s v1.12.3..HEAD'), calls.join('\n'));
  });

  it('asks git describe quietly, and with no tag at all counts from the root commit', () => {
    const { calls, quiet, run } = fakeRunner({ base: '(none)', noTags: true });
    release({ env: envOf('sprint-13/pro-devices'), run, log: () => {} });
    assert.deepEqual(quiet, ['git describe --tags --match v[0-9]* --abbrev=0']);
    assert.ok(calls.includes('git log --no-merges --format=- %s r001..HEAD'), calls.join('\n'));
  });

  it('a sprint branch pushes the tag, :<sha8> and :<version> and never :latest', () => {
    const { calls, run } = fakeRunner();
    const { lines, log } = output();
    const code = release({ env: envOf('sprint-13/pro-devices'), run, log });
    assert.equal(code, 0);
    assert.ok(calls.includes('git push origin refs/tags/v1.13.0'));
    assert.deepEqual(
      calls.filter((c) => c.startsWith('docker ')),
      [
        `docker tag aim ${TARGET}:${SHA}`,
        `docker push ${TARGET}:${SHA}`,
        `docker tag aim ${TARGET}:1.13.0`,
        `docker push ${TARGET}:1.13.0`,
      ],
    );
    assert.equal(
      calls.some((c) => c.includes(':latest')),
      false,
    );
    assert.doesNotMatch(lines.at(-1), /latest/);
  });

  it('a tag already on HEAD: no new tag, no tag push, the images pushed', () => {
    const { calls, run } = fakeRunner({ tagCommit: HEAD });
    const { lines, log } = output();
    const code = release({ env: envOf('sprint-13/pro-devices'), run, log });
    assert.equal(code, 0);
    assert.equal(
      calls.some((c) => c.includes(' tag -a ') || c.startsWith('git push')),
      false,
    );
    assert.equal(calls.filter((c) => c.startsWith('docker push')).length, 2);
    assert.ok(lines.some((l) => /already on HEAD.*rebuild of the release/.test(l)));
  });

  it('a tag on another commit exits 4 before any docker command', () => {
    const { calls, run } = fakeRunner({ tagCommit: OTHER });
    const { lines, log } = output();
    const code = release({ env: envOf('main'), run, log });
    assert.equal(code, 4);
    assert.equal(
      calls.some((c) => c.startsWith('docker') || c.startsWith('git push')),
      false,
    );
    assert.match(lines.join('\n'), /v1\.13\.0 already exists on another commit/);
  });

  it('sprint-12/x with minor 13 releases nothing and prints why', () => {
    const { calls, run } = fakeRunner();
    const { lines, log } = output();
    const code = release({ env: envOf('sprint-12/x'), run, log });
    assert.equal(code, 0);
    assert.deepEqual(calls, []);
    assert.match(lines.join('\n'), /Skipping release.*sprint-12\/x.*sprint 13/);
  });

  it('release-1.9.1 and feature/x release nothing', () => {
    for (const branch of ['release-1.9.1', 'feature/x']) {
      const { calls, run } = fakeRunner();
      const { lines, log } = output();
      assert.equal(release({ env: envOf(branch), run, log }), 0);
      assert.deepEqual(calls, [], branch);
      assert.match(lines.join('\n'), new RegExp(`Skipping release.*${branch}`));
    }
  });

  it('refuses to run without its inputs', () => {
    const { calls, run } = fakeRunner();
    const { lines, log } = output();
    const code = release({ env: { BRANCH_NAME: 'main' }, run, log });
    assert.equal(code, 2);
    assert.deepEqual(calls, []);
    assert.match(lines.join('\n'), /VERSION/);
  });
});

describe('the CLI', () => {
  let dir;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-ci-release-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const cli = (args, env) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, SHA, TARGET, APP_IMAGE: 'aim', ...env },
    });
  // `-C dir`, not a cwd option (Sonar S4036), and every identity setting spelled out so the case needs
  // no ~/.gitconfig (the Linux lane runs it as the unprivileged `node` user).
  const git = (...args) =>
    execFileSync(
      // eslint-disable-next-line sonarjs/no-os-command-from-path -- git on the developer's or the lane's PATH; a test of the release script, not product code
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'tag.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();

  it('--check exits 0 for a releasing branch and 3 with the reason for any other', () => {
    const yes = cli(['--check'], { BRANCH_NAME: 'sprint-13/pro-devices', VERSION: '1.13.0' });
    assert.equal(yes.status, 0);
    const no = cli(['--check'], { BRANCH_NAME: 'feature/x', VERSION: '1.13.0' });
    assert.equal(no.status, 3);
    assert.match(no.stdout, /Skipping release.*feature\/x/);
  });

  it('a skipped branch exits 0 and says why without touching git', () => {
    const r = cli([], { BRANCH_NAME: 'sprint-12/x', VERSION: '1.13.0' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Skipping release.*sprint-12\/x/);
  });

  it('a tag on another commit exits 4 in a real repository', () => {
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    git('tag', 'v1.13.0');
    git('commit', '-q', '--allow-empty', '-m', 'second');
    const r = cli([], { BRANCH_NAME: 'sprint-13/pro-devices', VERSION: '1.13.0' });
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.match(r.stdout, /v1\.13\.0 already exists on another commit/);
  });
});
