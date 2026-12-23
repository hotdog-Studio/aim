// Tests that every pointer from the apps into the docs lands on something: the link the desktop app's Settings shows, the
// docs section the camera's refusal names in words, the heading the worker's proxy line quotes, and every `docs/<name>.md#<anchor>`
// address or `(docs/<name>.md, <heading>)` quote in the sources of `apps/` and `packages/`. The sources are read as text; nothing
// is imported, so a change to a heading in the docs or to a pointer in the code fails here, not for a user.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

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

/** The anchors a Markdown file offers, in GitHub's way (a repeated heading gets `-1`, `-2`). */
function anchorsOf(markdown) {
  const taken = new Map();
  return headingsOf(markdown).map((heading) => slugOf(heading.text, taken));
}

/** The source files under `apps/` and `packages/`, without tests, component tests, generated output and dependencies. */
function sourceFiles(dir = ROOT, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', 'coverage', 'test-results'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === ROOT && !['apps', 'packages'].includes(entry.name)) continue;
      sourceFiles(full, found);
    } else if (/\.(?:ts|tsx|mjs|js)$/.test(entry.name) && !/\.(?:test|cy|d)\.(?:ts|tsx|mjs|js)$/.test(entry.name) && !/[\\/]test[\\/]/.test(full)) {
      found.push(path.relative(ROOT, full).replaceAll('\\', '/'));
    }
  }
  return found;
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

  it('the scan sees the sources of apps and packages and none of their tests', () => {
    const files = sourceFiles();
    assert.ok(files.includes('apps/web/src/lib/desktop-pane.ts'));
    assert.ok(files.includes('apps/worker/src/app.ts'));
    assert.equal(files.some((file) => /\.test\./.test(file) || file.includes('node_modules')), false);
  });
});
