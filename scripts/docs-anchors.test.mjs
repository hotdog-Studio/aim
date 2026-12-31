// Tests that every pointer from the apps into the docs lands on something: the link the desktop app's Settings shows, the
// docs section the camera's refusal names in words, the heading the worker's proxy line quotes, and every `docs/<name>.md#<anchor>`
// address or `(docs/<name>.md, <heading>)` quote in the sources of `apps/` and `packages/`. The sources are read as text; nothing
// is imported, so a change to a heading in the docs or to a pointer in the code fails here, not for a user.
//
// The docs' own links count too: every Markdown link with an anchor, `(#x)` or `(path.md#x)`, in the pages of the wiki, the README and the release notes must reach a heading of its target.
//
// The changelog's link lines count too: a section headed "released up to" a version has a link line that compares up to that version, and the Unreleased link starts at the version of the first such section, which is the newest. A heading that says "released up to" in another form is a problem too.
//
// Six sentences of the manuals are held to what the code does on both desktop systems: what a platform build makes (the pipeline's AppImage stages), who sets the parent link, who opens the system's dialogs and whose window is signed in by itself.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { listFiles } from './list-files.mjs';
import { PAGES } from './wiki.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

/**
 * GitHub's anchor for a heading: lower case; every character dropped except letters, digits, spaces, hyphens and underscores;
 * spaces become hyphens. `taken` counts the slugs already made in the same file, so a repeated one gets `-1`, `-2`.
 */
function slugOf(text, taken = new Map()) {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replaceAll(' ', '-');
  const seen = taken.get(base) ?? 0;
  taken.set(base, seen + 1);
  return seen === 0 ? base : `${base}-${seen}`;
}

/** The headings of a Markdown file outside code fences, as `{ level, text }`. Inline code marks are not part of the text. */
function headingsOf(markdown) {
  const found = [];
  let fence = null;
  for (const line of markdown.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line);
    if (mark) {
      if (fence === null) fence = mark[1][0];
      else if (mark[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^(#{1,6}) (.+)$/.exec(line);
    if (heading) found.push({ level: heading[1].length, text: heading[2].trim().replaceAll('`', '') });
  }
  return found;
}

/** The text of each heading that a Markdown file has more than once, once each, in the order of their second appearance. */
function repeatedHeadings(markdown) {
  const seen = new Set();
  const repeated = [];
  for (const { text } of headingsOf(markdown)) {
    if (seen.has(text) && !repeated.includes(text)) repeated.push(text);
    seen.add(text);
  }
  return repeated;
}

/** The anchors a Markdown file offers, in GitHub's way (a repeated heading gets `-1`, `-2`). */
function anchorsOf(markdown) {
  const taken = new Map();
  return headingsOf(markdown).map((heading) => slugOf(heading.text, taken));
}

/**
 * The source files under `apps/` and `packages/` of the checkout at `root`, without tests, component tests and declaration files. They are the checkout's own files (the repo's lister: the tracked
 * files, and in a tree that is not a checkout the walk that leaves out what `.gitignore` keeps out), so build output such as `.next` or `dist` is never read.
 */
function sourceFiles(root = ROOT) {
  return listFiles(root).filter(
    (file) => /^(?:apps|packages)\//.test(file) && /\.(?:ts|tsx|mjs|js)$/.test(file) && !/\.(?:test|cy|d)\.(?:ts|tsx|mjs|js)$/.test(file) && !/(?:^|\/)test\//.test(file),
  );
}

/** The pages whose links and headings are checked: the pages of the wiki, the README and the release notes. */
function pagesChecked() {
  return [...new Set([...PAGES.map((page) => page.source), 'README.md', ...readdirSync(path.join(ROOT, 'docs', 'release-notes')).filter((name) => name.endsWith('.md')).map((name) => `docs/release-notes/${name}`)])];
}

/** The lines of a Markdown file that are prose: outside code fences, with the inline code marks and what they hold taken out. */
function proseOf(text) {
  const prose = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line);
    if (mark === null) {
      if (fence === null) prose.push(line.replaceAll(/`[^`]*`/g, ''));
    } else if (fence === null) {
      fence = mark[1][0];
    } else if (mark[1][0] === fence) {
      fence = null;
    }
  }
  return prose.join('\n');
}

/** What is wrong with one link `[label](target)` of the file `file`, or undefined: a link with no anchor, an address and a link to a file that is not Markdown are not looked at. */
function linkProblem(file, text, label, target, readTarget) {
  const hash = target.indexOf('#');
  if (hash < 0 || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  const pathPart = target.slice(0, hash);
  const anchor = decodeURIComponent(target.slice(hash + 1));
  if (anchor === '' || (pathPart !== '' && !pathPart.endsWith('.md'))) return undefined;
  const doc = pathPart === '' ? file : path.posix.normalize(path.posix.join(path.posix.dirname(file), pathPart));
  const body = pathPart === '' ? text : readTarget(doc);
  const where = `${file}: [${label}](${target}): `;
  if (body === undefined) return `${where}${doc} is not in the repository`;
  return anchorsOf(body).includes(anchor) ? undefined : `${where}${doc} has no heading whose anchor is #${anchor}`;
}

/** The links with an anchor in `text` (the Markdown file `file`) that point at nothing: `(#x)` into the file itself, `(path.md#x)` into another Markdown file, read by `readTarget(path)` (its text, or undefined). Code is not read. */
function linkProblems(file, text, readTarget) {
  const prose = proseOf(text);
  const found = [];
  for (let at = prose.indexOf(']('); at >= 0; at = prose.indexOf('](', at + 2)) {
    const open = prose.lastIndexOf('[', at);
    const close = prose.indexOf(')', at);
    const target = close < 0 ? '' : prose.slice(at + 2, close);
    if (open >= 0 && target !== '' && !/\s/.test(target)) found.push(linkProblem(file, text, prose.slice(open + 1, at), target, readTarget));
  }
  return found.filter((problem) => problem !== undefined);
}

/** What is wrong with the pointers into the docs in one source file, and how many docs addresses with an anchor it holds. */
function problemsOf(file, text) {
  const problems = [];
  let addresses = 0;
  for (const match of text.matchAll(/docs\/([\w-]+\.md)(#[\w-]+)?/g)) {
    const doc = `docs/${match[1]}`;
    if (!existsSync(path.join(ROOT, doc))) {
      problems.push(`${file}: ${doc} is not in the repository`);
    } else if (match[2] !== undefined) {
      addresses += 1;
      if (!anchorsOf(read(doc)).includes(match[2].slice(1))) problems.push(`${file}: ${doc} has no heading whose anchor is ${match[2]}`);
    }
  }
  for (const match of text.matchAll(/\((docs\/[\w-]+\.md), (?:"([^"]+)"|([^)"]+)\))/g)) {
    const heading = match[2] ?? match[3];
    if (existsSync(path.join(ROOT, match[1])) && !headingsOf(read(match[1])).some((h) => h.text === heading)) {
      problems.push(`${file}: ${match[1]} has no heading whose text is exactly "${heading}"`);
    }
  }
  return { problems, addresses };
}

/**
 * Where the changelog's sections and the link lines at its end disagree. A section headed "released up to" a version has a link
 * line that compares up to that version, and the Unreleased link starts at the version of the first such section, which is the
 * newest: the sections go from new to old. A heading that says "released up to" in another form than
 * "## [name] - released up to `v1.2.3`" is a problem too, because nothing could be asked of it.
 */
function changelogLinkProblems(markdown) {
  const links = new Map([...markdown.matchAll(/^\[([^\]\n]+)\]: (\S+)$/gm)].map((match) => [match[1], match[2]]));
  const headings = markdown
    .split('\n')
    .filter((line) => line.startsWith('## ') && line.includes('released up to'))
    .map((line) => ({ line, parts: /^## \[([^\]\n]+)\] - released up to `(v[0-9.]+)`$/.exec(line) }));
  const released = headings.filter(({ parts }) => parts !== null).map(({ parts }) => ({ name: parts[1], version: parts[2] }));
  const problems = [
    ...headings.filter(({ parts }) => parts === null).map(({ line }) => `the heading "${line}" says "released up to" in another form than: ## [name] - released up to \`v1.2.3\``),
    ...released
      .filter(({ name, version }) => !(links.get(name) ?? '').endsWith(`...${version}`))
      .map(({ name, version }) => `the section [${name}] is released up to ${version}, and its link line does not end at that version`),
  ];
  const newest = released[0]?.version;
  if (newest !== undefined && !(links.get('Unreleased') ?? '').endsWith(`/compare/${newest}...HEAD`)) {
    problems.push(`the Unreleased link does not start at ${newest}`);
  }
  return problems;
}

describe('the slug of a heading', () => {
  it('follows GitHub: lower case, only letters, digits, spaces, hyphens and underscores kept, spaces to hyphens', () => {
    assert.equal(slugOf("Chromium's sandbox on Linux"), 'chromiums-sandbox-on-linux');
    assert.equal(slugOf('Cameras on Linux'), 'cameras-on-linux');
    assert.equal(slugOf("Behind a proxy for AIM's own requests"), 'behind-a-proxy-for-aims-own-requests');
    assert.equal(slugOf('Start-up, shutdown and crashes'), 'start-up-shutdown-and-crashes');
    assert.equal(slugOf('A_b: c (d)'), 'a_b-c-d');
  });

  it('gives a repeated heading -1, then -2', () => {
    assert.deepEqual(anchorsOf('# One\n\n## Two\n\n## Two\n\n### Two\n'), ['one', 'two', 'two-1', 'two-2']);
  });

  it('skips a line that looks like a heading inside a code fence, and the inline code marks of a heading', () => {
    assert.deepEqual(anchorsOf('# Real\n\n```sh\n# a comment\n```\n\n## The `AIM_DESKTOP` row\n'), ['real', 'the-aim_desktop-row']);
  });
});

describe('the pointers from the apps into the docs', () => {
  it("the link in the desktop app's Settings reaches a heading of the doc it names", () => {
    const source = read('apps/web/src/lib/desktop-pane.ts');
    const url = /SANDBOX_LINK_URL\s*=\s*'([^']+)'/.exec(source)?.[1];
    assert.ok(url, 'SANDBOX_LINK_URL is not in apps/web/src/lib/desktop-pane.ts');
    const parts = /^https:\/\/github\.com\/hotdog-studio\/aim\/blob\/main\/(docs\/[\w-]+\.md)#([\w-]+)$/.exec(url);
    assert.ok(parts, `${url} is not an address of a docs file on main with an anchor`);
    assert.ok(existsSync(path.join(ROOT, parts[1])), `${parts[1]} is not in the repository`);
    assert.ok(anchorsOf(read(parts[1])).includes(parts[2]), `${parts[1]} has no heading whose anchor is #${parts[2]}`);
  });

  it("the camera's refusal names a section of the docs in words, and that heading exists with exactly those words", () => {
    const source = read('apps/worker/src/sources/camera/usb-access-linux.ts');
    const named = /docs: (\w+), "([^"]+)"/.exec(source);
    assert.ok(named, 'ACCESS_REFUSED_MESSAGE no longer names a docs section as `docs: <name>, "<heading>"`');
    const file = `docs/${named[1]}.md`;
    assert.ok(existsSync(path.join(ROOT, file)), `${file} is not in the repository`);
    assert.ok(headingsOf(read(file)).some((heading) => heading.text === named[2]), `${file} has no heading whose text is exactly "${named[2]}"`);
  });

  it("the worker's proxy line quotes a heading of docs/deploy.md exactly", () => {
    const source = read('apps/worker/src/app.ts');
    const named = /\((docs\/deploy\.md), ([^)"]+)\)/.exec(source);
    assert.ok(named, 'the proxy line no longer ends with (docs/deploy.md, <heading>)');
    assert.ok(headingsOf(read(named[1])).some((heading) => heading.text === named[2]), `${named[1]} has no heading whose text is exactly "${named[2]}"`);
  });

  it('every docs address with an anchor in the sources resolves, and every docs file they name is in the repository', () => {
    const problems = [];
    let addresses = 0;
    for (const file of sourceFiles()) {
      const found = problemsOf(file, read(file));
      problems.push(...found.problems);
      addresses += found.addresses;
    }
    assert.ok(addresses >= 1, 'the scan found no docs address with an anchor: its pattern or its folders are wrong');
    assert.deepEqual(problems, []);
  });

  it('the scan reads no build output: a compiled file under .next, dist or coverage is never a source', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-anchors-'));
    try {
      for (const file of ['apps/web/src/a.ts', 'apps/web/src/a.test.ts', 'apps/web/.next/server/chunk.js', 'apps/worker/dist/main.mjs', 'packages/core/coverage/x.js', 'packages/core/src/b.ts', 'scripts/c.mjs']) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), '// docs/deploy.md#nothing-here\n');
      }
      assert.deepEqual(sourceFiles(root), ['apps/web/src/a.ts', 'packages/core/src/b.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the scan sees the sources of apps and packages and none of their tests', () => {
    const files = sourceFiles();
    assert.ok(files.includes('apps/web/src/lib/desktop-pane.ts'));
    assert.ok(files.includes('apps/worker/src/app.ts'));
    assert.equal(files.some((file) => /\.test\./.test(file) || file.includes('node_modules')), false);
  });
});

describe("the docs' own links with an anchor", () => {
  const pages = { 'docs/a.md': '# One\n\n## Two\n\n## Two\n', 'docs/sub/b.md': '# Bee\n' };
  const readPage = (file) => pages[file];

  it('finds a link whose anchor is not a heading of its target, in the same file and in another', () => {
    const text = '# One\n\n## Two\n\n## Two\n\nSee [here](#nope), [ok](#one), [ok too](#two-1), [there](sub/b.md#gone) and [fine](sub/b.md#bee).\n';
    assert.deepEqual(linkProblems('docs/a.md', text, readPage), [
      'docs/a.md: [here](#nope): docs/a.md has no heading whose anchor is #nope',
      'docs/a.md: [there](sub/b.md#gone): docs/sub/b.md has no heading whose anchor is #gone',
    ]);
  });

  it('leaves alone a link in a code fence or an inline code mark, an address, and a link with no anchor or to a file that is not Markdown', () => {
    const text = [
      'Fine: [a](https://example.org/x.md#y) [b](a.md) [c](../apps/web/src/x.ts#symbol) [d](mailto:a@b.c)',
      'In code: `[e](#nope)`',
      '```md',
      '[f](#nope)',
      '```',
      '',
    ].join('\n');
    assert.deepEqual(linkProblems('docs/x.md', text, readPage), []);
  });

  it('says so when the target file is not there', () => {
    assert.deepEqual(linkProblems('docs/x.md', '[g](missing.md#a)\n', readPage), ['docs/x.md: [g](missing.md#a): docs/missing.md is not in the repository']);
  });

  it('holds for every page of the wiki, the README and the release notes', () => {
    const files = pagesChecked();
    const problems = files.flatMap((file) => linkProblems(file, read(file), (target) => (existsSync(path.join(ROOT, target)) ? read(target) : undefined)));
    assert.ok(files.length >= 13, 'the list of files lost most of its pages');
    assert.deepEqual(problems, []);
  });

  it('finds a heading that a file has twice, which the anchors of a link cannot tell apart', () => {
    assert.deepEqual(repeatedHeadings('# One\n\n## Two\n\n### Three\n\n## Two\n\n```sh\n# Two\n```\n\n## Three\n'), ['Two', 'Three']);
    assert.deepEqual(repeatedHeadings('# One\n\n## Two\n\n## The `Two` row\n'), []);
  });

  it('no page of the wiki, the README or the release notes has the same heading twice: a link to the second one would open the first', () => {
    // The changelog repeats Added, Changed and Fixed under every version, as its format says, and nothing links to one of them.
    const problems = pagesChecked()
      .filter((file) => file !== 'CHANGELOG.md')
      .flatMap((file) => repeatedHeadings(read(file)).map((text) => `${file}: the heading "${text}" is there more than once`));
    assert.deepEqual(problems, []);
  });
});

describe("the changelog's sections and its link lines", () => {
  const page = (heading, ...links) => `# Changelog\n\n${heading}\n\nText.\n\n${links.join('\n')}\n`;
  const heading = '## [2.1.x] - released up to `v2.1.4`';
  const unreleased = '[Unreleased]: https://example.org/compare/v2.1.4...HEAD';
  const section = '[2.1.x]: https://example.org/compare/v2.0.9...v2.1.4';
  const behind = 'the section [2.1.x] is released up to v2.1.4, and its link line does not end at that version';

  it('finds a released section whose link line is missing or ends at another version, and an Unreleased link that is missing or starts elsewhere', () => {
    assert.deepEqual(changelogLinkProblems(page(heading, unreleased, section)), []);
    assert.deepEqual(changelogLinkProblems(page(heading, unreleased)), [behind]);
    assert.deepEqual(changelogLinkProblems(page(heading, unreleased, '[2.1.x]: https://example.org/compare/v2.0.9...v2.1.3')), [behind]);
    assert.deepEqual(changelogLinkProblems(page(heading, unreleased, '[2.1.x]: https://example.org/compare/v2.0.9...v2.1.40')), [behind]);
    assert.deepEqual(changelogLinkProblems(page(heading, '[Unreleased]: https://example.org/compare/v2.1.3...HEAD', section)), ['the Unreleased link does not start at v2.1.4']);
    assert.deepEqual(changelogLinkProblems(page(heading, section)), ['the Unreleased link does not start at v2.1.4']);
  });

  it('asks nothing of a section whose heading names no version: one with a date, or one that is not released', () => {
    assert.deepEqual(changelogLinkProblems(page('## [2.1.x] - 2026-01-01', '[Unreleased]: https://example.org/compare/v1.0.0...HEAD')), []);
    assert.deepEqual(changelogLinkProblems(page('## [2.1.x] - not released yet')), []);
  });

  it('finds a heading that says "released up to" in another form, because nothing could be asked of it', () => {
    const otherForm = (line) => [`the heading "${line}" says "released up to" in another form than: ## [name] - released up to \`v1.2.3\``];
    assert.deepEqual(changelogLinkProblems(page('## [2.1.x] - released up to v2.1.4', unreleased, section)), otherForm('## [2.1.x] - released up to v2.1.4'));
    assert.deepEqual(changelogLinkProblems(page('## [2.1.x] - released up to `v2.1.4` ', unreleased, section)), otherForm('## [2.1.x] - released up to `v2.1.4` '));
    assert.deepEqual(changelogLinkProblems(page('## 2.1.x, released up to `v2.1.4`', unreleased, section)), otherForm('## 2.1.x, released up to `v2.1.4`'));
    assert.deepEqual(changelogLinkProblems(page(`${heading}\n\n## [2.0.x] - released up to 2.0.9`, unreleased, section)), otherForm('## [2.0.x] - released up to 2.0.9'));
  });

  it('holds for the changelog: each "released up to" heading and its link line name one version, and Unreleased starts at the newest', () => {
    assert.deepEqual(changelogLinkProblems(read('CHANGELOG.md')), []);
  });
});

describe('the manuals name both desktop apps where the one shell does the same on both, and every platform artefact a platform build makes', () => {
  const appImageStages = ["stage('AppImage: x64')", "stage('AppImage: arm64')"];

  it('says that a build of main, and a branch build that asks for the platform work, also make the two Linux AppImages (the pipeline has their stages)', () => {
    const pipeline = read('Jenkinsfile');
    for (const stage of appImageStages) assert.ok(pipeline.includes(stage), `the pipeline has ${stage}`);
    assert.ok(read('docs/testing.md').includes('also builds the Linux arm64 image, the Windows app and the two Linux AppImages on build agents of their platforms,'), 'docs/testing.md, how CI checks a change');
    assert.ok(read('docs/deploy.md').includes('(a branch build can ask for the arm64 image, the Windows app and the two Linux AppImages with the build parameter `BUILD_PLATFORMS`)'), 'docs/deploy.md, the images of a release');
  });

  it('says that the desktop apps, not the Windows one alone, set the parent link, offer the system\'s folder and file dialogs and sign their own window in', () => {
    assert.ok(read('apps/desktop/src/server.ts').includes("AIM_PARENT_LINK: 'stdin'"), 'the one shell of both apps sets the parent link');
    assert.match(read('apps/desktop/src/pickers.ts'), /win32: [^\n]*linux: /, 'the pickers know both systems');
    const operations = read('docs/operations.md');
    const plugins = read('docs/plugins.md');
    assert.ok(operations.includes('(`AIM_PARENT_LINK=stdin`, set by the desktop apps; [deploy.md](deploy.md#the-desktop-switches))'), 'docs/operations.md, the stop under a parent');
    assert.ok(operations.includes("- In a desktop app's own window (Windows: [deploy.md](deploy.md#the-desktop-app); Linux: [deploy.md](deploy.md#the-linux-desktop-app)) the window is signed in by itself"), 'docs/operations.md, the account section in the window');
    assert.ok(plugins.includes("In the desktop apps (Windows and Linux) it is the text input and a **Choose…** button that opens the system's folder dialog"), 'docs/plugins.md, the folder field');
    assert.ok(plugins.includes("In the desktop apps (Windows and Linux) it is the text input and a **Choose…** button that opens the system's file dialog"), 'docs/plugins.md, the file field');
    for (const [name, text] of [['docs/operations.md', operations], ['docs/plugins.md', plugins]]) {
      for (const old of ["In the Windows desktop app's own window", 'set by the Windows desktop app', 'In the Windows desktop app it is']) assert.ok(!text.includes(old), `${name} no longer says "${old}"`);
    }
  });
});
