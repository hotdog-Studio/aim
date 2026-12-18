// scripts/wiki.mjs — the GitHub wiki, generated from docs/ (docs/versioning.md, "The wiki").
//
//   node scripts/wiki.mjs build <folder>     writes the wiki's pages into <folder>
//   GITHUB_USER=... GITHUB_TOKEN=... node scripts/wiki.mjs publish
//
// docs/ is the only place the pages are written. `build` makes one wiki page of each file in PAGES (its relative links rewritten: to another page of the wiki, or to the file on
// `main` in the repository), a Home page from a short index and a _Sidebar. `publish` clones the wiki, replaces its pages with the built ones, commits and pushes when anything
// changed. Nothing is kept by hand in the wiki: a page edited there is overwritten by the next publish.
//
// Environment of `publish`: GITHUB_TOKEN (a token that may write the repository; read here and handed to git through its environment, never on a command line, never printed),
// GITHUB_USER (default x-access-token), GITHUB_REPOSITORY (owner/name, default hotdog-Studio/aim), BRANCH_NAME (when set, only `main` publishes), WIKI_URL (the wiki's git address,
// default https://github.com/<repository>.wiki.git; for a test).
// Exit codes: 0 published or already up to date; 1 failed; 2 a bad command line; 3 SKIPPED (no token, GitHub refused it, or the branch is not main).
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile as readFileFromDisk, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { git as runGit } from './git.mjs';

export const DEFAULT_REPOSITORY = 'hotdog-Studio/aim';
export const DEFAULT_BRANCH = 'main';
export const EXIT_PUBLISHED = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_SKIPPED = 3;

/** The pages of the wiki: the file in the repository, the page's name (hyphens for spaces), a title and one line for the index. */
export const PAGES = [
  { source: 'docs/deploy.md', page: 'Installing-and-Upgrading', title: 'Installing and upgrading', blurb: 'Install and run AIM: Docker, the Windows app, cameras over FTP, upgrades.' },
  { source: 'docs/operations.md', page: 'User-Manual', title: 'User manual', blurb: 'Every setting and behaviour, source by source and destination by destination.' },
  { source: 'docs/architecture.md', page: 'Architecture', title: 'Architecture', blurb: 'How the worker, the web app, the desktop shell and the shared core fit together.' },
  { source: 'docs/plugins.md', page: 'Plugins', title: 'Plugins', blurb: 'Add a source, a destination or a transform.' },
  { source: 'docs/api.md', page: 'HTTP-API', title: 'HTTP API', blurb: 'Signing in, and every operation of the HTTP API.' },
  { source: 'docs/testing.md', page: 'Testing', title: 'Testing', blurb: 'The test layers, the preflights and how to run them.' },
  { source: 'docs/versioning.md', page: 'Versioning-and-Releases', title: 'Versioning and releases', blurb: 'The version numbers, and how a release is made.' },
  { source: 'docs/accessibility.md', page: 'Accessibility', title: 'Accessibility', blurb: 'What the web UI does for accessibility, and its known exceptions.' },
  { source: 'docs/demo.md', page: 'Demo', title: 'Demo', blurb: 'Try AIM without hardware.' },
  { source: 'CONTRIBUTING.md', page: 'Contributing', title: 'Contributing', blurb: 'Set up, test and open a pull request.' },
  { source: 'CHANGELOG.md', page: 'Changelog', title: 'Changelog', blurb: 'What each release changed.' },
];

/** Guides under docs/ that are deliberately not on the wiki (a path and the reason). Every other docs/*.md must be in PAGES: scripts/wiki.test.mjs fails on a new one. */
export const NOT_PUBLISHED = [];

const LINK = /(!?)\[([^\]]{0,400})\]\(([^)\s]{1,400})\)/g;

/** Rewrites the relative links of one file's text. `pageOf(path)` names the wiki page of a repository file (or undefined), `exists(path)` says whether a file or folder is in the repository. */
export function rewriteLinks(text, { source, repository, branch = DEFAULT_BRANCH, pageOf, exists, problems = [] }) {
  let fenced = false;
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      return line.replaceAll(LINK, (whole, bang, label, target) => {
        if (/^([a-z][a-z0-9+.-]*:|\/\/|mailto:)/i.test(target)) return whole;
        const [rawPath, anchor] = splitAnchor(target);
        if (rawPath === '') return whole;
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(source), rawPath));
        const page = pageOf(resolved);
        const hash = anchor === undefined ? '' : `#${anchor}`;
        if (page !== undefined) return `${bang}[${label}](${page}${hash})`;
        if (!exists(resolved)) {
          problems.push(`${source}: the link ${target} points at ${resolved}, which is not in the repository`);
          return whole;
        }
        const base = bang ? `https://raw.githubusercontent.com/${repository}/${branch}` : `https://github.com/${repository}/blob/${branch}`;
        return `${bang}[${label}](${base}/${resolved}${hash})`;
      });
    })
    .join('\n');
}

function splitAnchor(target) {
  const at = target.indexOf('#');
  return at < 0 ? [target, undefined] : [target.slice(0, at), target.slice(at + 1)];
}

/** The Home page: a short index of the pages, from PAGES. */
export function homeText({ repository, pages = PAGES }) {
  const lines = pages.map(({ page, title, blurb }) => `- [${title}](${page}): ${blurb}`);
  return [
    '# AIM: Automatic Import Machine',
    '',
    'AIM imports photos and videos from memory cards, cameras, a drop folder and browser uploads, checks every copy, and sends them to folders, Immich, rclone remotes, restic and other destinations.',
    `The code, the issues and the releases are in the [repository](https://github.com/${repository}); its [README](https://github.com/${repository}#readme) is the front page.`,
    '',
    '## Pages',
    '',
    ...lines,
    '',
    `These pages are generated from the \`docs/\` folder of the repository (\`scripts/wiki.mjs\`). To change one, change the file there: an edit made on the wiki is overwritten.`,
    '',
  ].join('\n');
}

/** The _Sidebar page. */
export function sidebarText({ repository, pages = PAGES }) {
  return ['**[Home](Home)**', '', ...pages.map(({ page, title }) => `- [${title}](${page})`), '', `[Repository](https://github.com/${repository}) | [Releases](https://github.com/${repository}/releases)`, ''].join('\n');
}

/** The header comment of a generated page. */
export function headerOf(source) {
  return `<!-- Generated from ${source} by scripts/wiki.mjs. Edit that file in the repository: a change made on this page is overwritten. -->\n\n`;
}

/**
 * Builds every page. Returns `{ files: Map<'Name.md', text>, problems }`; a problem is a link that points at nothing.
 * `readFile(path)` returns the file's text, `exists(path)` whether a file or folder exists (both relative to the repository root).
 */
export async function buildPages({ repository = DEFAULT_REPOSITORY, branch = DEFAULT_BRANCH, readFile, exists, pages = PAGES }) {
  const bySource = new Map(pages.map(({ source, page }) => [source, page]));
  const problems = [];
  const files = new Map();
  files.set('Home.md', homeText({ repository, pages }));
  files.set('_Sidebar.md', sidebarText({ repository, pages }));
  for (const { source, page } of pages) {
    const text = await readFile(source); // NOSONAR S9382: pages are read in the list's order, so the problems come out in a stable order
    files.set(`${page}.md`, headerOf(source) + rewriteLinks(text, { source, repository, branch, pageOf: (target) => bySource.get(target), exists, problems }));
  }
  return { files, problems };
}

// What stops a publish before the wiki is touched: the branch, then the token. Null when it goes on.
function precheck(env, log) {
  if (env.BRANCH_NAME && env.BRANCH_NAME !== DEFAULT_BRANCH) {
    log(`wiki SKIPPED: '${env.BRANCH_NAME}' is not ${DEFAULT_BRANCH}, the only branch that publishes the wiki`);
    return EXIT_SKIPPED;
  }
  if (!env.GITHUB_TOKEN) {
    log('wiki SKIPPED: no GitHub token (the GitHub credential is not available to this build)');
    return EXIT_SKIPPED;
  }
  return null;
}

const REFUSED = /returned error: (?:401|403|404)\b|authentication failed|repository not found|could not read username|permission to .{1,200} denied/i;

/** The git environment that carries the credential: an extra header through GIT_CONFIG_*, so the token is on no command line. */
export function authEnv({ user, token }) {
  const basic = Buffer.from(`${user}:${token}`).toString('base64');
  return { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}

/**
 * Builds the pages and publishes them to the wiki. Returns the exit code and says what happened through `log`.
 * `git(cwd, args, { env })` runs git, `root` is the repository's folder, `scratch` a folder to clone into.
 */
export async function publishWiki({ env, root = '.', scratch, git, log }) {
  const stopped = precheck(env, log);
  if (stopped !== null) return stopped;
  const repository = env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY;
  const url = env.WIKI_URL || `https://github.com/${repository}.wiki.git`;
  const gitEnv = authEnv({ user: env.GITHUB_USER || 'x-access-token', token: env.GITHUB_TOKEN });
  try {
    const { files, problems } = await buildPages({ repository, readFile: (file) => readFileFromDisk(path.join(root, file), 'utf8'), exists: (file) => existsSync(path.join(root, file)) });
    if (problems.length > 0) {
      for (const problem of problems) log(`wiki: ${problem}`);
      throw new Error(`${problems.length} link(s) point at nothing`);
    }
    const clone = path.join(scratch, 'wiki');
    const refused = runOrSkip(() => git(scratch, ['clone', '--quiet', url, 'wiki'], { env: gitEnv }), 'GitHub refused the credential or the wiki is not there', log);
    if (refused) return EXIT_SKIPPED;
    await replacePages(clone, files);
    git(clone, ['add', '--all']);
    if (git(clone, ['status', '--porcelain']).trim() === '') {
      log('wiki: already up to date');
      return EXIT_PUBLISHED;
    }
    git(clone, ['-c', 'user.name=AIM CI', '-c', 'user.email=ci@invalid', 'commit', '--quiet', '-m', 'Update the wiki from docs/']);
    if (runOrSkip(() => git(clone, ['push', '--quiet', 'origin', 'HEAD'], { env: gitEnv }), 'GitHub refused the push', log)) return EXIT_SKIPPED;
    log(`wiki published: ${files.size} pages`);
    return EXIT_PUBLISHED;
  } catch (error) {
    log(`wiki FAILED: ${firstLine(error.message)}`);
    return EXIT_FAILED;
  }
}

// Runs a git step. True when GitHub refused it (the caller skips); anything else that goes wrong is thrown.
function runOrSkip(step, what, log) {
  try {
    step();
    return false;
  } catch (error) {
    if (!REFUSED.test(error.message)) throw error;
    log(`wiki SKIPPED: ${what} (${firstLine(error.message)})`);
    return true;
  }
}

// The wiki's folder holds exactly the built pages afterwards (a page nobody builds any more goes).
async function replacePages(folder, files) {
  for (const name of await readdir(folder)) {
    if (name !== '.git') await rm(path.join(folder, name), { recursive: true, force: true }); // NOSONAR S9382: a folder's few entries, one at a time
  }
  for (const [name, text] of files) await writeFile(path.join(folder, name), text); // NOSONAR S9382: a dozen small files, one at a time
}

function firstLine(text) {
  return String(text).split('\n').find((line) => line.trim() !== '')?.trim().replaceAll(/\s+/g, ' ') ?? '';
}

async function main(argv) {
  const [command, folder] = argv;
  const log = (line) => console.log(line);
  const root = process.cwd();
  if (command === 'build' && folder) {
    const repository = process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY;
    const { files, problems } = await buildPages({ repository, readFile: (file) => readFileFromDisk(path.join(root, file), 'utf8'), exists: (file) => existsSync(path.join(root, file)) });
    for (const problem of problems) log(`wiki: ${problem}`);
    if (problems.length > 0) return EXIT_FAILED;
    await mkdir(folder, { recursive: true });
    for (const [name, text] of files) await writeFile(path.join(folder, name), text); // NOSONAR S9382: a dozen small files, one at a time
    log(`wiki: ${files.size} pages written to ${folder}`);
    return EXIT_PUBLISHED;
  }
  if (command === 'publish') {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'aim-wiki-'));
    try {
      return await publishWiki({ env: process.env, root, scratch, git: runGit, log });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  log('usage: node scripts/wiki.mjs build <folder> | publish');
  return EXIT_USAGE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
