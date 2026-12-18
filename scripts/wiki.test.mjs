// Tests for scripts/wiki.mjs: the pages built from docs/ as pure functions, and `publishWiki` driven against a local bare repository standing in for the wiki.
// No network and no token that is real. Run with `node --test scripts/wiki.test.mjs`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { authEnv, buildPages, homeText, NOT_PUBLISHED, PAGES, publishWiki, rewriteLinks, sidebarText } from './wiki.mjs';
import { git } from './git.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const REPO = 'hotdog-Studio/aim';
const exists = (file) => existsSync(path.join(ROOT, file));
const read = (file) => readFile(path.join(ROOT, file), 'utf8');
const pageOf = (file) => ({ 'docs/api.md': 'HTTP-API', 'docs/deploy.md': 'Installing-and-Upgrading' })[file];
const options = { source: 'docs/testing.md', repository: REPO, pageOf, exists: (file) => ['README.md', 'scripts', 'docs/img/a.png'].includes(file), problems: [] };

describe('rewriteLinks', () => {
  it('turns a link to another page of the wiki into that page, keeping the anchor', () => {
    assert.equal(rewriteLinks('see [the API](api.md#state) and [deploy](deploy.md)', options), 'see [the API](HTTP-API#state) and [deploy](Installing-and-Upgrading)');
  });

  it('turns a link to any other file or folder of the repository into its address on main', () => {
    assert.equal(rewriteLinks('[readme](../README.md#license) [scripts](../scripts)', options), `[readme](https://github.com/${REPO}/blob/main/README.md#license) [scripts](https://github.com/${REPO}/blob/main/scripts)`);
  });

  it('turns an image into a raw address', () => {
    assert.equal(rewriteLinks('![shot](img/a.png)', options), `![shot](https://raw.githubusercontent.com/${REPO}/main/docs/img/a.png)`);
  });

  it('leaves absolute addresses, mailto links and a same-page anchor alone', () => {
    const text = '[a](https://example.com/x.md) [b](mailto:x@example.com) [c](#here) [d](//example.com/y)';
    assert.equal(rewriteLinks(text, options), text);
  });

  it('leaves what is inside a fenced block alone', () => {
    const text = '```md\n[x](api.md)\n```\n[x](api.md)';
    assert.equal(rewriteLinks(text, options), '```md\n[x](api.md)\n```\n[x](HTTP-API)');
  });

  it('records a link that points at nothing, and leaves it', () => {
    const problems = [];
    const out = rewriteLinks('[gone](missing.md)', { ...options, problems });
    assert.equal(out, '[gone](missing.md)');
    assert.equal(problems.length, 1);
    assert.match(problems[0], /docs\/missing\.md/);
  });
});

describe('the pages of this repository', () => {
  it('build with every link resolved: each source exists and no link points at nothing', async () => {
    const { files, problems } = await buildPages({ repository: REPO, readFile: read, exists });
    assert.deepEqual(problems, []);
    assert.equal(files.size, PAGES.length + 2);
    for (const { page } of PAGES) assert.ok(files.has(`${page}.md`), page);
  });

  it('name each page once, from a file that is tracked in docs/ or at the root', () => {
    assert.equal(new Set(PAGES.map((p) => p.page)).size, PAGES.length);
    assert.equal(new Set(PAGES.map((p) => p.source)).size, PAGES.length);
    for (const { source } of PAGES) assert.ok(exists(source), source);
  });

  it('leave no guide of docs/ behind: each docs/*.md is a page or on the list of files that are not published', async () => {
    const guides = (await readdir(path.join(ROOT, 'docs'))).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`);
    const known = new Set([...PAGES.map((p) => p.source), ...NOT_PUBLISHED]);
    assert.deepEqual(guides.filter((guide) => !known.has(guide)), [], 'a new guide is added to PAGES (or to NOT_PUBLISHED, with the reason) in scripts/wiki.mjs');
    for (const file of NOT_PUBLISHED) assert.ok(exists(file), `${file} is on NOT_PUBLISHED and is not there`);
  });

  it('link to no page of the wiki that is not built, and to nothing in the private folders', async () => {
    const { files } = await buildPages({ repository: REPO, readFile: read, exists });
    const names = new Set([...files.keys()].map((n) => n.replace(/\.md$/, '')));
    for (const [name, text] of files) {
      assert.ok(!/superpowers|scripts\/sdd/.test(text), `${name} mentions a private folder`);
      for (const m of text.matchAll(/\]\(([A-Za-z0-9-]+)(?:#[^)]*)?\)/g)) assert.ok(names.has(m[1]), `${name} links the page ${m[1]}, which does not exist`);
    }
  });

  it('name no private machine, account or address', async () => {
    const { files } = await buildPages({ repository: REPO, readFile: read, exists });
    for (const [name, text] of files) assert.ok(!/chimera|\.ts\.net|prodesk|winvm|linvm|pi02|thomasedward|omb-github|@gmail/i.test(text), name);
  });

  it('give Home a list of every page and the sidebar a link to every page', () => {
    const home = homeText({ repository: REPO });
    const side = sidebarText({ repository: REPO });
    for (const { page } of PAGES) {
      assert.ok(home.includes(`](${page})`), `Home lacks ${page}`);
      assert.ok(side.includes(`](${page})`), `the sidebar lacks ${page}`);
    }
  });

  it('say on each page which file it comes from', async () => {
    const { files } = await buildPages({ repository: REPO, readFile: read, exists });
    assert.ok(files.get('HTTP-API.md').startsWith('<!-- Generated from docs/api.md by scripts/wiki.mjs'));
  });
});

describe('authEnv', () => {
  it('hands the credential to git as an environment header, never as an address', () => {
    const env = authEnv({ user: 'u', token: 't' });
    assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from('u:t').toString('base64')}`);
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  });
});

describe('publishWiki', () => {
  const made = [];
  after(async () => {
    for (const dir of made) await rm(dir, { recursive: true, force: true });
  });

  async function scene() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-wiki-test-'));
    made.push(dir);
    const bare = path.join(dir, 'remote.git');
    const seed = path.join(dir, 'seed');
    git(dir, ['init', '--quiet', '--bare', 'remote.git']);
    git(dir, ['init', '--quiet', 'seed']);
    await writeFile(path.join(seed, 'Home.md'), 'GitHub starter page\n');
    await writeFile(path.join(seed, 'Hand-written.md'), 'a page somebody wrote by hand\n');
    git(seed, ['add', '--all']);
    git(seed, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '--quiet', '-m', 'first']);
    git(seed, ['push', '--quiet', bare, 'HEAD:refs/heads/master']);
    git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
    const scratch = path.join(dir, 'scratch');
    git(dir, ['init', '--quiet', 'scratch']);
    return { bare, scratch, lines: [], log(line) { this.lines.push(line); } };
  }

  const baseEnv = (bare) => ({ GITHUB_TOKEN: 'ghp_fake', WIKI_URL: bare, BRANCH_NAME: 'main' });

  it('replaces the wiki with the built pages in one commit, and drops a page nobody builds', async () => {
    const s = await scene();
    const code = await publishWiki({ env: baseEnv(s.bare), root: ROOT, scratch: s.scratch, git, log: (l) => s.log(l) });
    assert.equal(code, 0, s.lines.join('\n'));
    const show = (file) => git(s.bare, ['show', `HEAD:${file}`]);
    assert.match(show('Home.md'), /^# AIM: Automatic Import Machine/);
    assert.match(show('HTTP-API.md'), /Generated from docs\/api\.md/);
    assert.throws(() => show('Hand-written.md'));
    assert.equal(git(s.bare, ['rev-list', '--count', 'HEAD']).trim(), '2');
  });

  it('pushes nothing when the wiki already holds the same pages', async () => {
    const s = await scene();
    const first = path.join(s.scratch, 'first');
    const again = path.join(s.scratch, 'again');
    await mkdir(first, { recursive: true });
    await mkdir(again, { recursive: true });
    assert.equal(await publishWiki({ env: baseEnv(s.bare), root: ROOT, scratch: first, git, log: (l) => s.log(l) }), 0);
    assert.equal(await publishWiki({ env: baseEnv(s.bare), root: ROOT, scratch: again, git, log: (l) => s.log(l) }), 0);
    assert.ok(s.lines.includes('wiki: already up to date'));
    assert.equal(git(s.bare, ['rev-list', '--count', 'HEAD']).trim(), '2');
  });

  it('is skipped, not failed, with no token', async () => {
    const lines = [];
    const code = await publishWiki({ env: { BRANCH_NAME: 'main' }, root: ROOT, scratch: os.tmpdir(), git: () => assert.fail('git must not run'), log: (l) => lines.push(l) });
    assert.equal(code, 3);
    assert.match(lines[0], /SKIPPED: no GitHub token/);
  });

  it('is skipped on a branch that is not main', async () => {
    const code = await publishWiki({ env: { BRANCH_NAME: 'sprint-20/x', GITHUB_TOKEN: 'ghp_fake' }, root: ROOT, scratch: os.tmpdir(), git: () => assert.fail('git must not run'), log: () => {} });
    assert.equal(code, 3);
  });

  it('is skipped when GitHub refuses the credential on the clone', async () => {
    const lines = [];
    const refusing = () => { throw new Error('git clone failed: remote: Invalid username or password.\nfatal: Authentication failed for https://github.com/x.wiki.git/'); };
    const code = await publishWiki({ env: { GITHUB_TOKEN: 'ghp_fake' }, root: ROOT, scratch: os.tmpdir(), git: refusing, log: (l) => lines.push(l) });
    assert.equal(code, 3);
    assert.match(lines.join('\n'), /SKIPPED: GitHub refused/);
  });

  it('is skipped when GitHub refuses the push', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-wiki-push-'));
    made.push(dir);
    const lines = [];
    const fake = (cwd, args) => {
      if (args[0] === 'clone') mkdirSync(path.join(cwd, 'wiki'));
      if (args.includes('status')) return ' M Home.md\n';
      if (args.includes('push')) throw new Error('git push failed: remote: Permission to hotdog-Studio/aim.wiki.git denied to x.\nfatal: unable to access: The requested URL returned error: 403');
      return '';
    };
    const code = await publishWiki({ env: { GITHUB_TOKEN: 'ghp_fake' }, root: ROOT, scratch: dir, git: fake, log: (l) => lines.push(l) });
    assert.equal(code, 3, lines.join('\n'));
    assert.match(lines.join('\n'), /SKIPPED: GitHub refused the push/);
  });

  it('does not take any error that says "not found" for a refusal: git missing is a failure', async () => {
    const lines = [];
    const missing = () => { throw new Error('spawn git: command not found'); };
    const code = await publishWiki({ env: { GITHUB_TOKEN: 'ghp_fake' }, root: ROOT, scratch: os.tmpdir(), git: missing, log: (l) => lines.push(l) });
    assert.equal(code, 1);
    assert.match(lines.join('\n'), /wiki FAILED/);
  });

  it('fails, and says why, on any other error', async () => {
    const lines = [];
    const broken = () => { throw new Error('git clone failed: the disk is full'); };
    const code = await publishWiki({ env: { GITHUB_TOKEN: 'ghp_fake' }, root: ROOT, scratch: os.tmpdir(), git: broken, log: (l) => lines.push(l) });
    assert.equal(code, 1);
    assert.match(lines.join('\n'), /wiki FAILED: git clone failed: the disk is full/);
  });

  it('never puts the token on a command line or in its log', async () => {
    const lines = [];
    const args = [];
    const spy = (cwd, a) => { args.push(a.join(' ')); throw new Error('git clone failed: the disk is full'); };
    await publishWiki({ env: { GITHUB_TOKEN: 'ghp_secretValue' }, root: ROOT, scratch: os.tmpdir(), git: spy, log: (l) => lines.push(l) });
    assert.ok(![...args, ...lines].some((t) => t.includes('ghp_secretValue')));
  });
});
