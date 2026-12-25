// Tests for scripts/github-release.mjs: the body and the checksums as pure functions, and `publish` driven through a fake GitHub (no network, no token, nothing real is created).
// Run with `node --test scripts/github-release.test.mjs` (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile as readFromDisk, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Readable } from 'node:stream';
import { URL, URLSearchParams } from 'node:url';

import {
  BODY_LIMIT,
  buildBody,
  checksumsText,
  commitLine,
  fileTable,
  FIRST_PREVIOUS_TAG,
  megabytes,
  notesPath,
  parseCommits,
  previousReleaseTag,
  publish,
  sha256Of,
} from './github-release.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const REPO = 'hotdog-Studio/aim';
const VERSION = '1.19.26';
const TAG = 'v1.19.26';
const INSTALLER = `AIM-${VERSION}-win-x64-setup.exe`;
const ZIP = `AIM-${VERSION}-win-x64.zip`;
const APPIMAGE_X64 = `AIM-${VERSION}-linux-x86_64.AppImage`;
const APPIMAGE_ARM64 = `AIM-${VERSION}-linux-arm64.AppImage`;
const UPDATE_WINDOWS = 'latest.yml';
const UPDATE_X64 = 'latest-linux.yml';
const UPDATE_ARM64 = 'latest-linux-arm64.yml';
const TOKEN = 'ghp_thisIsAFakeTokenForTheTests0123456789';

const installerBytes = Buffer.from('installer bytes');
const zipBytes = Buffer.from('zip bytes, a few more of them');
const x64Bytes = Buffer.from('x64 appimage bytes');
const arm64Bytes = Buffer.from('arm64 appimage bytes, again a few more');
const updateWindowsBytes = Buffer.from('update file of the installer');
const updateX64Bytes = Buffer.from('update file of the x64 appimage');
const updateArm64Bytes = Buffer.from('update file of the arm64 appimage, a little longer');
/** The four apps of a release, in the order the release lists them: the files people download, and the rows of its table. */
const FILES = [
  { name: INSTALLER, bytes: installerBytes.length, sha256: sha256Of(installerBytes) },
  { name: ZIP, bytes: zipBytes.length, sha256: sha256Of(zipBytes) },
  { name: APPIMAGE_X64, bytes: x64Bytes.length, sha256: sha256Of(x64Bytes) },
  { name: APPIMAGE_ARM64, bytes: arm64Bytes.length, sha256: sha256Of(arm64Bytes) },
];
/** The three update files, which the release attaches after the apps and does not list in its table. */
const UPDATES = [
  { name: UPDATE_WINDOWS, bytes: updateWindowsBytes.length, sha256: sha256Of(updateWindowsBytes) },
  { name: UPDATE_X64, bytes: updateX64Bytes.length, sha256: sha256Of(updateX64Bytes) },
  { name: UPDATE_ARM64, bytes: updateArm64Bytes.length, sha256: sha256Of(updateArm64Bytes) },
];
/** The seven files, in the order the release attaches them (SHA256SUMS comes after). */
const ALL_FILES = [...FILES, ...UPDATES];
const ALL_NAMES = ALL_FILES.map((file) => file.name);

describe('the release notes of the version the repository is at', () => {
  it('exist and are not empty: main can never release a minor with no hand-written notes', () => {
    const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const text = readFileSync(path.join(ROOT, notesPath(version)), 'utf8');
    assert.ok(text.trim().length > 200, `${notesPath(version)} is empty or a stub`);
  });

  it('are named by the minor: 1.19.26 reads docs/release-notes/1.19.md', () => {
    assert.equal(notesPath('1.19.26'), 'docs/release-notes/1.19.md');
    assert.equal(notesPath('1.7.0'), 'docs/release-notes/1.7.md');
    assert.throws(() => notesPath('1.19'), /not MAJOR\.MINOR\.PATCH/);
  });

  it('name the published image, ghcr.io/hotdog-studio/aim, and no other registry', () => {
    const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const text = readFileSync(path.join(ROOT, notesPath(version)), 'utf8');
    assert.ok(text.includes('ghcr.io/hotdog-studio/aim'), 'the image is named');
    assert.ok(!/docker\.io|docker hub|no prebuilt image/i.test(text), 'no other registry, and no claim that none is published');
    const names = text.match(/\b[a-z0-9.-]+\.(?:io|com)\/[\w./-]+/g) ?? [];
    assert.ok(names.every((name) => name.startsWith('ghcr.io/hotdog-studio/aim')), names.join(', '));
  });

  it('keep to plain words: no ruling, decision or task numbers and no machine names', () => {
    const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const text = readFileSync(path.join(ROOT, notesPath(version)), 'utf8');
    assert.ok(!/\b(?:D\d{2,3}|R\d{3,4}|Task \d+)\b/.test(text), 'no D/R/Task numbers');
    assert.ok(!/the-ci-host|the-windows-agent|the-linux-desktop-agent|the-arm64-agent|\.ts\.net|jenkins/i.test(text), 'no internal host names');
  });
});

describe('the checksums and the sizes', () => {
  it('SHA256SUMS is `<sha256>  <name>` per line, sorted by name, LF, the text sha256sum -c reads', () => {
    const text = checksumsText([
      { name: 'b.zip', sha256: 'b'.repeat(64) },
      { name: 'a.exe', sha256: 'a'.repeat(64) },
    ]);
    assert.equal(text, `${'a'.repeat(64)}  a.exe\n${'b'.repeat(64)}  b.zip\n`);
  });

  it('sha256Of is the real hash', () => {
    assert.equal(sha256Of(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('a size is megabytes of 1,048,576 bytes with one decimal', () => {
    assert.equal(megabytes(1_048_576), '1.0 MB');
    assert.equal(megabytes(327_155_712), '312.0 MB');
    assert.equal(megabytes(0), '0.0 MB');
  });
});

describe('the download table', () => {
  it('has one row per file: a link to the attached file, its size and its hash', () => {
    const table = fileTable({ repository: REPO, tag: TAG, files: FILES });
    const lines = table.split('\n');
    assert.equal(lines[0], '| File | Size | SHA-256 |');
    assert.equal(lines.length, 6, 'the header, its rule and the four files');
    assert.ok(lines[2].includes(`[${INSTALLER}](https://github.com/${REPO}/releases/download/${TAG}/${INSTALLER})`));
    assert.ok(lines[2].includes(`\`${FILES[0].sha256}\``));
    assert.ok(lines[3].includes('0.0 MB'));
  });

  it('has a row for each AppImage, linked to the file attached under its own name, in the order of the release\'s files', () => {
    const table = fileTable({ repository: REPO, tag: TAG, files: FILES });
    const lines = table.split('\n');
    assert.ok(lines[4].startsWith(`| [${APPIMAGE_X64}](https://github.com/${REPO}/releases/download/${TAG}/${APPIMAGE_X64}) | `));
    assert.ok(lines[5].startsWith(`| [${APPIMAGE_ARM64}](https://github.com/${REPO}/releases/download/${TAG}/${APPIMAGE_ARM64}) | `));
    assert.ok(lines[4].includes(`\`${FILES[2].sha256}\``) && lines[5].includes(`\`${FILES[3].sha256}\``));
  });
});

describe('the commit list', () => {
  it('reads `git log --format=%h<TAB>%s` and drops blank lines', () => {
    assert.deepEqual(parseCommits('abc1234\tfix(a): one\n\ndef5678\tdocs: two\twith a tab\n'), [
      { sha: 'abc1234', subject: 'fix(a): one' },
      { sha: 'def5678', subject: 'docs: two\twith a tab' },
    ]);
  });

  it('writes `- <subject> (<short sha>)`', () => {
    assert.equal(commitLine({ sha: 'abc1234', subject: 'fix(app): the menu' }), '- fix(app): the menu (abc1234)');
  });

  it('a subject is text: markup is escaped and an @name notifies nobody', () => {
    const line = commitLine({ sha: 'abc1234', subject: 'fix <script> a | b & @someone and a@b' });
    assert.ok(line.includes('&lt;script&gt;') && line.includes(String.raw`\|`) && line.includes('&amp;'));
    assert.ok(line.includes('@​someone'), 'a zero-width space after the @ of a name');
    assert.ok(!/@someone/.test(line));
  });
});

const IMAGE_REF = `ghcr.io/hotdog-studio/aim:${VERSION}`;
const WHATS_NEW = '## AIM 1.19\n\nA new thing.';
const bodyOf = (overrides = {}) =>
  buildBody({
    repository: REPO,
    version: VERSION,
    previousTag: 'v1.18.6',
    whatsNew: WHATS_NEW,
    files: FILES,
    commits: [
      { sha: 'aaaaaaa', subject: 'feat(app): one' },
      { sha: 'bbbbbbb', subject: 'fix(app): two' },
    ],
    ...overrides,
  });

describe('the body', () => {
  it('has its parts in this order: the notes, Download, Install and upgrade, Changes (links, then the collapsed list)', () => {
    const body = bodyOf();
    const at = (needle) => {
      const i = body.indexOf(needle);
      assert.ok(i >= 0, `the body has ${needle}`);
      return i;
    };
    const order = [at('## AIM 1.19'), at('## Download'), at('## Install and upgrade'), at('## Changes'), at('<details>'), at('</details>')];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  it('tells how to install on Windows and then on Linux, the Linux bullet exactly as the release prints it for this version', () => {
    const body = bodyOf();
    const windows = `- **Windows:** run \`${INSTALLER}\`. It installs for your account only, with no administrator prompt, and a newer installer upgrades AIM in place: it asks a running AIM to quit and waits for the file being copied. Your settings and catalogue stay. The zip is the same app as a folder: unzip it anywhere you can write and run \`AIM.exe\`.`;
    const linux = `- **Linux (x64 or arm64):** download \`AIM-${VERSION}-linux-x86_64.AppImage\` (or \`-linux-arm64\`), make it executable (\`chmod +x\`) and run it. It runs on Ubuntu 22.04 or newer, or any Linux at least as new.`;
    assert.ok(body.includes(`${windows}\n\n${linux}\n\n- **Docker (Linux):**`), 'the Linux bullet follows the Windows one and comes before the Docker line');
    const withImage = bodyOf({ image: IMAGE_REF });
    assert.ok(withImage.includes(`${windows}\n\n${linux}\n\n## Docker`), 'with the published image, the Linux bullet is the last of the list');
    assert.equal(body.split('chmod +x').length - 1, 1, 'said once');
  });

  it('names the version in the Linux bullet from the version given, not from a file list', () => {
    const body = bodyOf({ version: '1.20.4', files: FILES.map((file) => ({ ...file, name: file.name.replace(VERSION, '1.20.4') })) });
    assert.ok(body.includes('download `AIM-1.20.4-linux-x86_64.AppImage` (or `-linux-arm64`)'));
  });

  it('says the installer is unsigned and how to get past SmartScreen, and how to verify with SHA256SUMS', () => {
    const body = bodyOf();
    assert.match(body, /not signed/);
    assert.match(body, /More info.*Run anyway/);
    assert.match(body, /sha256sum -c SHA256SUMS/);
  });

  it('links docs/deploy.md and docs/operations.md at the tag, CHANGELOG.md at the tag and the comparison with the previous tag', () => {
    const body = bodyOf();
    assert.ok(body.includes(`https://github.com/${REPO}/blob/${TAG}/docs/deploy.md`));
    assert.ok(body.includes(`https://github.com/${REPO}/blob/${TAG}/docs/operations.md`));
    assert.ok(body.includes(`https://github.com/${REPO}/blob/${TAG}/CHANGELOG.md`));
    assert.ok(body.includes(`https://github.com/${REPO}/compare/v1.18.6...${TAG}`));
  });

  it('lists every commit in a collapsed details block that counts them', () => {
    const body = bodyOf();
    assert.match(body, /<details><summary>2 commits<\/summary>\n\n- feat\(app\): one \(aaaaaaa\)\n- fix\(app\): two \(bbbbbbb\)\n\n<\/details>/);
    assert.match(bodyOf({ commits: [{ sha: 'aaaaaaa', subject: 'x' }] }), /<summary>1 commit<\/summary>/);
  });

  it('with the previous tag not in the checkout it lists no commits and keeps the comparison link', () => {
    const body = bodyOf({ commits: null });
    assert.ok(!body.includes('<details>'));
    assert.ok(body.includes('/compare/v1.18.6...'));
  });

  it('stays under GitHub\'s limit with a huge history: the list is cut and says how many are left', () => {
    const commits = Array.from({ length: 6000 }, (_, i) => ({ sha: (1_000_000 + i).toString(16), subject: `feat(area): a commit with a rather long subject line number ${i}` }));
    const body = bodyOf({ commits });
    assert.ok(body.length <= BODY_LIMIT, `${body.length} characters`);
    assert.match(body, /<summary>6000 commits<\/summary>/);
    const left = /- … and (\d+) more \(see the compare link\)/.exec(body);
    assert.ok(left !== null && Number(left[1]) > 0 && Number(left[1]) < 6000);
    const shown = body.split('\n').filter((line) => line.startsWith('- feat(area)')).length;
    assert.equal(shown + Number(left[1]), 6000, 'what is shown plus what is cut is every commit');
    assert.ok(body.trimEnd().endsWith('</details>'), 'the block is closed');
  });

  it('names no registry and no pull of a prebuilt image: none is published, Docker is built from a clone', () => {
    const body = bodyOf();
    assert.ok(!/docker pull|\bregistry\b|ghcr\.io|docker\.io|hotdogstudio/i.test(body), 'no pull, registry or image name');
    assert.match(body, /no prebuilt image is published: build and run it from a clone/);
  });

  it('with the published image it has a Docker section: the pull of the exact tag, both architectures, a link to docs/deploy.md at the tag; the no-image line is gone', () => {
    const body = bodyOf({ image: IMAGE_REF });
    const docker = body.slice(body.indexOf('## Docker'), body.indexOf('## Changes'));
    assert.ok(docker.length > 0 && body.indexOf('## Install and upgrade') < body.indexOf('## Docker'), 'after Install and upgrade, before Changes');
    assert.ok(docker.includes(`docker pull ${IMAGE_REF}`));
    assert.match(docker, /linux\/amd64 and linux\/arm64/);
    assert.ok(docker.includes(`https://github.com/${REPO}/blob/${TAG}/docs/deploy.md`));
    assert.ok(!body.includes('no prebuilt image'));
  });

  it('without the image it has no Docker section and no pull: the line about building from a clone stays', () => {
    for (const image of [undefined, null, '']) {
      const body = bodyOf({ image });
      assert.ok(!body.includes('## Docker') && !body.includes('docker pull'));
      assert.match(body, /no prebuilt image is published/);
    }
  });

  it('a short history is not cut and has no "and more" line', () => {
    assert.ok(!bodyOf().includes('and 0 more') && !bodyOf().includes('more (see'));
  });
});

describe('which release came before', () => {
  it('is the newest release that is not a draft and not this one', () => {
    const releases = [{ tag_name: TAG }, { tag_name: 'v1.19.99', draft: true }, { tag_name: 'v1.18.6' }, { tag_name: 'v1.18.5' }];
    assert.equal(previousReleaseTag(releases, TAG), 'v1.18.6');
    assert.equal(previousReleaseTag([], TAG), null);
    assert.equal(previousReleaseTag([{ tag_name: TAG }], TAG), null);
  });
});

/** What an upload body holds, read to its end: a Buffer or a string whole, a stream chunk by chunk (`chunks` says how many came). */
async function collect(body) {
  if (body === undefined || typeof body === 'string' || Buffer.isBuffer(body)) return { bytes: Buffer.from(body ?? ''), chunks: 1 };
  const parts = [];
  for await (const part of body) parts.push(Buffer.from(part));
  return { bytes: Buffer.concat(parts), chunks: parts.length };
}

/** A fake GitHub: records every request, answers from `state`; `fail` maps `<METHOD> <path>` to a status. */
function fakeGitHub({ releases = [], tagRelease = null, repo = { permissions: { push: true } }, fail = {}, releaseNow = { id: 77, draft: true } } = {}) {
  const calls = [];
  const state = { created: null, patched: null, published: null, uploads: [], deleted: [], deletedReleases: [] };
  const answer = (status, json = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => json, text: async () => JSON.stringify(json) });
  const byTag = tagRelease === null ? answer(404) : answer(200, tagRelease);
  const fetch = async (url, { method = 'GET', headers = {}, body, duplex } = {}) => {
    const { pathname, search } = new URL(url);
    const key = `${method} ${pathname}`;
    calls.push({ key, url, headers, body, search });
    if (fail[key] !== undefined) return answer(fail[key], { message: 'no' });
    if (key === `GET /repos/${REPO}`) return answer(200, repo);
    if (key === `GET /repos/${REPO}/releases`) return answer(200, releases);
    if (key === `GET /repos/${REPO}/releases/tags/${TAG}`) return byTag;
    if (key === `POST /repos/${REPO}/releases`) {
      state.created = JSON.parse(body);
      return answer(201, { id: 77, draft: true, html_url: `https://github.com/${REPO}/releases/untagged-77`, assets: [] });
    }
    if (key === `GET /repos/${REPO}/releases/77`) return answer(200, releaseNow);
    if (key === `PATCH /repos/${REPO}/releases/77`) {
      state.published = JSON.parse(body);
      return answer(200, { id: 77, draft: false, html_url: `https://github.com/${REPO}/releases/tag/${TAG}` });
    }
    if (method === 'DELETE' && /^\/repos\/[^/]+\/[^/]+\/releases\/\d+$/.test(pathname)) {
      state.deletedReleases.push(pathname.split('/').at(-1));
      return answer(204);
    }
    if (key === `PATCH /repos/${REPO}/releases/${tagRelease?.id}`) {
      state.patched = JSON.parse(body);
      return answer(200, tagRelease);
    }
    if (method === 'DELETE' && pathname.startsWith(`/repos/${REPO}/releases/assets/`)) {
      state.deleted.push(pathname.split('/').at(-1));
      return answer(204);
    }
    if (method === 'POST' && pathname.endsWith('/assets')) {
      const received = await collect(body);
      state.uploads.push({ name: new URL(url).searchParams.get('name'), bytes: received.bytes, chunks: received.chunks, length: headers['Content-Length'], duplex, host: new URL(url).host });
      return answer(201);
    }
    return answer(500, { message: `unexpected ${key}` });
  };
  return { fetch, calls, state };
}

/** The files of a workspace: the notes, the seven artifacts (`without` names some that are not there; `empty` names some that are empty) and, unless `sums` is false or a text, SHA256SUMS. */
function fakeDisk({ sums = true, notes = '## AIM 1.19\n\nHand-written.\n', without = [], empty = [] } = {}) {
  const artifacts = [[INSTALLER, installerBytes], [ZIP, zipBytes], [APPIMAGE_X64, x64Bytes], [APPIMAGE_ARM64, arm64Bytes], [UPDATE_WINDOWS, updateWindowsBytes], [UPDATE_X64, updateX64Bytes], [UPDATE_ARM64, updateArm64Bytes]];
  const files = new Map([
    [path.join('.', 'docs', 'release-notes', '1.19.md'), Buffer.from(notes)],
    ...artifacts.filter(([name]) => !without.includes(name)).map(([name, bytes]) => [path.join('.', 'aim-desktop', name), empty.includes(name) ? Buffer.alloc(0) : bytes]),
  ]);
  if (sums !== false) files.set(path.join('.', 'aim-desktop', 'SHA256SUMS'), Buffer.from(typeof sums === 'string' ? sums : checksumsText(ALL_FILES)));
  const artifactPaths = new Set(artifacts.map(([name]) => path.join('.', 'aim-desktop', name)));
  const bytesOf = (file) => {
    const bytes = files.get(path.normalize(file));
    if (bytes === undefined) throw new Error(`ENOENT ${file}`);
    return bytes;
  };
  /** What the code did with the release files: the paths it measured, hashed and opened, and how many streams were open at once, at most. */
  const touched = { sized: [], hashed: [], opened: [], open: 0, maxOpen: 0 };
  /** The release files are never read whole: a whole-file read of one of the seven is refused, so a release that still held them in memory fails here. */
  const readFile = async (file) => {
    if (artifactPaths.has(path.normalize(file))) throw new Error(`a whole-file read of ${path.basename(file)}: a release file is only ever streamed`);
    return bytesOf(file);
  };
  readFile.touched = touched;
  readFile.disk = {
    size: async (file) => {
      touched.sized.push(path.normalize(file));
      return bytesOf(file).length;
    },
    hash: async (file) => {
      touched.hashed.push(path.normalize(file));
      return createHash('sha256').update(bytesOf(file)).digest('hex');
    },
    open: (file) => {
      const bytes = bytesOf(file);
      touched.opened.push(path.normalize(file));
      // two or three chunks of a file, so that a consumer that wants it whole has to put them together
      async function* chunks() {
        touched.open += 1;
        touched.maxOpen = Math.max(touched.maxOpen, touched.open);
        try {
          const step = Math.max(1, Math.ceil(bytes.length / 3));
          for (let at = 0; at < bytes.length; at += step) yield bytes.subarray(at, at + step);
        } finally {
          touched.open -= 1;
        }
      }
      return Readable.from(chunks());
    },
  };
  return readFile;
}

const fakeGit = ({ have = true, log = 'aaaaaaa\tfeat(app): one\nbbbbbbb\tfix(app): two\n' } = {}) => {
  const calls = [];
  const git = (args) => {
    calls.push(args.join(' '));
    if (!have) throw new Error('unknown revision');
    return args[0] === 'log' ? log : 'abc';
  };
  return { git, calls };
};

/** A clock that has moved `step` milliseconds at each reading, so a test can say how long an upload took. */
const steppedClock = (step) => {
  let at = 0;
  return () => {
    at += step;
    return at;
  };
};

const run = async ({ env = {}, gh = fakeGitHub(), git = fakeGit(), disk = fakeDisk(), now = steppedClock(2500) } = {}) => {
  const lines = [];
  const code = await publish({
    env: { VERSION, GITHUB_TOKEN: TOKEN, BRANCH_NAME: 'main', ...env },
    root: '.',
    fetch: gh.fetch,
    git: git.git,
    readFile: disk,
    disk: disk.disk,
    now,
    log: (line) => lines.push(line),
  });
  return { code, lines, gh, git };
};

describe('publish: a new release', () => {
  it('creates the release of the tag as a draft, titled AIM <version>, not a pre-release, with the body of the notes, the table and the commits, and publishes it at the end', async () => {
    const { code, gh, lines } = await run();
    assert.equal(code, 0, lines.join('\n'));
    assert.equal(gh.state.created.tag_name, TAG);
    assert.equal(gh.state.created.name, `AIM ${VERSION}`);
    assert.equal(gh.state.created.draft, true, 'a draft until every file is on it');
    assert.equal(gh.state.created.prerelease, false);
    assert.deepEqual(gh.state.published, { draft: false });
    const body = gh.state.created.body;
    assert.ok(body.startsWith('## AIM 1.19\n\nHand-written.'));
    assert.ok(body.includes(FILES[0].sha256) && body.includes(FILES[1].sha256));
    assert.ok(body.includes('feat(app): one (aaaaaaa)'));
    assert.ok(lines.some((line) => line === `GitHub release published: https://github.com/${REPO}/releases/tag/${TAG}`), 'the link is the published release\'s, not the draft\'s');
  });

  it('attaches the installer, the zip, the two AppImages, the three update files and then SHA256SUMS, with the bytes of the files, from the uploads host', async () => {
    const { gh } = await run();
    assert.deepEqual(gh.state.uploads.map((u) => u.name), [...ALL_NAMES, 'SHA256SUMS']);
    assert.deepEqual(ALL_NAMES, [INSTALLER, ZIP, APPIMAGE_X64, APPIMAGE_ARM64, UPDATE_WINDOWS, UPDATE_X64, UPDATE_ARM64]);
    assert.ok(gh.state.uploads.every((u) => u.host === 'uploads.github.com'));
    assert.ok(gh.state.uploads[0].bytes.equals(installerBytes));
    assert.ok(gh.state.uploads[2].bytes.equals(x64Bytes) && gh.state.uploads[3].bytes.equals(arm64Bytes));
    assert.ok(gh.state.uploads[4].bytes.equals(updateWindowsBytes) && gh.state.uploads[5].bytes.equals(updateX64Bytes) && gh.state.uploads[6].bytes.equals(updateArm64Bytes));
    assert.equal(gh.state.uploads[7].bytes.toString(), checksumsText(ALL_FILES));
    const sums = checksumsText(ALL_FILES);
    for (const name of ALL_NAMES) assert.ok(sums.includes(`  ${name}\n`), `SHA256SUMS lists ${name}`);
  });

  it('puts the four apps in the body\'s table with their own sizes and hashes, and no row for an update file', async () => {
    const { gh } = await run();
    const body = gh.state.created.body;
    for (const file of FILES) assert.ok(body.includes(`| [${file.name}](https://github.com/${REPO}/releases/download/${TAG}/${file.name}) | 0.0 MB | \`${file.sha256}\` |`), file.name);
    for (const file of UPDATES) assert.ok(!body.includes(file.name) && !body.includes(file.sha256), `no row for ${file.name}`);
    assert.equal(body.split('\n').filter((line) => line.startsWith('| [')).length, 4);
  });

  it('says for each attachment its name, its size in MB and the seconds its upload took, one line each, in the order of the uploads', async () => {
    const { lines } = await run({ now: steppedClock(2500) });
    const attached = lines.filter((line) => line.startsWith('attached '));
    assert.deepEqual(attached, [...ALL_NAMES, 'SHA256SUMS'].map((name) => `attached ${name} (0.0 MB in 2.5 s)`));
  });

  it('measures the seconds of each file by itself: a file whose upload took no time says 0.0 s', async () => {
    const readings = [0, 41_200, 41_200, 41_200, 41_200, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000];
    const now = () => readings.shift() ?? 100_000;
    const { lines } = await run({ now });
    assert.ok(lines.includes(`attached ${INSTALLER} (0.0 MB in 41.2 s)`), lines.join('\n'));
    assert.ok(lines.includes(`attached ${ZIP} (0.0 MB in 0.0 s)`));
  });

  it('uploads each release file from a stream with its exact length, and SHA256SUMS from its own bytes with its length too', async () => {
    const { gh, code, lines } = await run();
    assert.equal(code, 0, lines.join('\n'));
    const expected = [installerBytes, zipBytes, x64Bytes, arm64Bytes, updateWindowsBytes, updateX64Bytes, updateArm64Bytes, Buffer.from(checksumsText(ALL_FILES))];
    assert.deepEqual(gh.state.uploads.map((u) => u.length), expected.map((bytes) => String(bytes.length)), 'Content-Length is the exact size of each body');
    assert.deepEqual(gh.state.uploads.map((u) => u.bytes.length), expected.map((bytes) => bytes.length));
    assert.ok(gh.state.uploads.slice(0, 7).every((u) => u.chunks > 1), 'a release file arrives in pieces: a stream, never one Buffer');
    assert.ok(gh.state.uploads.slice(0, 7).every((u) => u.duplex === 'half'), 'the stream body of a release file is sent half-duplex, as fetch requires');
  });

  it('never reads a release file whole: it measures and hashes each by itself, opens one stream after the other, and only the notes and SHA256SUMS are read', async () => {
    const disk = fakeDisk();
    const { code, lines } = await run({ disk });
    assert.equal(code, 0, lines.join('\n'));
    const aimDesktop = (name) => path.join('.', 'aim-desktop', name);
    const names = ALL_NAMES.map(aimDesktop);
    assert.deepEqual(disk.touched.sized.toSorted(), names.toSorted(), 'each size is asked of the file system');
    assert.deepEqual(disk.touched.hashed.toSorted(), names.toSorted(), 'each hash is made from its stream');
    assert.deepEqual(disk.touched.opened, names, 'one stream per release file, in the order of the uploads');
    assert.equal(disk.touched.maxOpen, 1, 'at most one release file is being read at a time: its buffers are all the memory a file costs');
    assert.equal(disk.touched.open, 0, 'and every stream is finished');
  });

  it('the fake file system refuses a whole read of a release file, so the test above would fail on code that held one', async () => {
    const disk = fakeDisk();
    await assert.rejects(() => disk(path.join('.', 'aim-desktop', APPIMAGE_X64)), /a release file is only ever streamed/);
    assert.ok((await disk(path.join('.', 'aim-desktop', 'SHA256SUMS'))).length > 0, 'SHA256SUMS is small and read whole');
  });

  it('opens a file\'s stream only when its turn comes: not before the file before it was uploaded', async () => {
    const disk = fakeDisk();
    const gh = fakeGitHub();
    const seen = [];
    const fetch = async (url, init) => {
      seen.push(`${init?.method ?? 'GET'} ${new URL(url).searchParams.get('name') ?? new URL(url).pathname.split('/').at(-1)} opened=${disk.touched.opened.length}`);
      return gh.fetch(url, init);
    };
    const { code } = await run({ gh: { ...gh, fetch }, disk });
    assert.equal(code, 0);
    const mark = (prefix) => seen.findIndex((entry) => entry.startsWith(prefix));
    assert.match(seen[mark(`POST ${INSTALLER}`)], /opened=1$/, 'the installer\'s stream is open when its upload starts, and no other');
    assert.match(seen[mark(`POST ${ZIP}`)], /opened=2$/);
    assert.match(seen[mark(`POST ${APPIMAGE_ARM64}`)], /opened=4$/);
  });

  it('a release file whose stream fails mid-upload fails the release with its line, opens no later file, and the stream is destroyed by the release itself', async () => {
    const disk = fakeDisk();
    const gh = fakeGitHub();
    // a stream that sends a piece and then fails; it does not destroy itself on the error, so only the release can release it
    let broken;
    const open = disk.disk.open;
    disk.disk.open = (file) => {
      const real = open(file);
      if (path.basename(file) !== ZIP) return real;
      real.destroy();
      let sent = 0;
      broken = new Readable({
        autoDestroy: false,
        read() {
          sent += 1;
          if (sent === 1) this.push(Buffer.alloc(10));
          else this.emit('error', new Error('the disk stopped answering'));
        },
      });
      return broken;
    };
    // the fetch of this test reads the stream the way a real one does and gives up with the stream's error, and tears nothing down
    const fetch = async (url, init) => {
      if (init?.method === 'POST' && init.body === broken) {
        init.body.resume();
        await new Promise((_ignored, reject) => init.body.once('error', reject));
      }
      return gh.fetch(url, init);
    };
    const { code, lines } = await run({ gh: { ...gh, fetch }, disk });
    assert.equal(code, 1, lines.join('\n'));
    assert.ok(lines.includes('GitHub release FAILED: the disk stopped answering'), lines.join('\n'));
    assert.deepEqual(gh.state.uploads.map((u) => u.name), [INSTALLER], 'the installer went up, the zip failed, and nothing after it was sent');
    assert.deepEqual(gh.state.deletedReleases, ['77'], 'the draft that was left is deleted');
    assert.equal(gh.state.published, null, 'and never published');
    assert.deepEqual(disk.touched.opened, [INSTALLER, ZIP].map((name) => path.join('.', 'aim-desktop', name)), 'no file after the failed one was opened');
    assert.equal(broken.destroyed, true, 'the failed file\'s stream is destroyed by the release, not left to the fetch');
  });

  it('makes SHA256SUMS from the bytes when the archive step did not leave one', async () => {
    const { code, gh } = await run({ disk: fakeDisk({ sums: false }) });
    assert.equal(code, 0);
    assert.equal(gh.state.uploads[7].bytes.toString(), checksumsText(ALL_FILES));
  });

  it('lists the commits since the previous release\'s tag, merges left out, and falls back to v1.18.6 when GitHub has no release', async () => {
    const first = await run();
    assert.ok(first.git.calls.some((c) => c === `log --no-merges --format=%h%x09%s ${FIRST_PREVIOUS_TAG}..refs/tags/${TAG}`), first.git.calls.join(' | '));
    const next = await run({ gh: fakeGitHub({ releases: [{ tag_name: 'v1.19.20' }] }) });
    assert.ok(next.git.calls.some((c) => c.endsWith('v1.19.20..refs/tags/v1.19.26')));
    assert.ok(next.gh.state.created.body.includes('/compare/v1.19.20...v1.19.26'));
  });

  it('sends the token in the Authorization header of every call and never in a log line, a body or a URL', async () => {
    const { gh, lines } = await run();
    assert.ok(gh.calls.every((c) => c.headers.Authorization === `Bearer ${TOKEN}`));
    assert.ok(!lines.join('\n').includes(TOKEN));
    assert.ok(!gh.calls.some((c) => c.url.includes(TOKEN) || String(c.body).includes(TOKEN)));
  });

  it('with the previous tag missing from the checkout, still publishes, without the commit list', async () => {
    const { code, gh, lines } = await run({ git: fakeGit({ have: false }) });
    assert.equal(code, 0);
    assert.ok(!gh.state.created.body.includes('<details>'));
    assert.ok(lines.some((line) => /is not in this checkout/.test(line)));
  });
});

describe('publish: the Docker section is made only when the images were published (GHCR_IMAGE)', () => {
  it('GHCR_IMAGE set to this version\'s tag puts the Docker section in the release body', async () => {
    const { code, gh } = await run({ env: { GHCR_IMAGE: IMAGE_REF } });
    assert.equal(code, 0);
    assert.ok(gh.state.created.body.includes(`docker pull ${IMAGE_REF}`));
    assert.ok(gh.state.created.body.includes('## Docker'));
  });

  it('GHCR_IMAGE unset or empty leaves the body as it was: no Docker section', async () => {
    for (const env of [{}, { GHCR_IMAGE: '' }]) {
      const { gh } = await run({ env });
      assert.ok(!gh.state.created.body.includes('## Docker'));
      assert.ok(gh.state.created.body.includes('no prebuilt image is published'));
    }
  });

  it('a GHCR_IMAGE that is not this version\'s ghcr.io/hotdog-studio/aim tag is not put in the notes: it is said and ignored', async () => {
    for (const bad of ['ghcr.io/hotdog-studio/aim:1.19.27', 'example.com/x/y:1.19.26', `ghcr.io/hotdog-studio/aim:${VERSION}; rm -rf`, 'latest']) {
      const { code, gh, lines } = await run({ env: { GHCR_IMAGE: bad } });
      assert.equal(code, 0);
      assert.ok(!gh.state.created.body.includes('## Docker') && !gh.state.created.body.includes(bad));
      assert.ok(lines.some((line) => /GHCR_IMAGE/.test(line)), bad);
    }
  });
});

/**
 * A release of the tag that is already published, as the first build made it: the names given are on it as files (the four apps with the first build's size of 5 MB and its own hashes in the body's table, which are not the bytes of the
 * build that is run again), and the body is the one that build wrote.
 */
function publishedRelease(names, { id = 5 } = {}) {
  const apps = FILES.map((file) => ({ name: file.name, bytes: 5_242_880, sha256: sha256Of(`the first build's ${file.name}`) }));
  const body = buildBody({ repository: REPO, version: VERSION, previousTag: 'v1.18.6', whatsNew: '## AIM 1.19\n\nThe notes of the first build.', files: apps, commits: [], image: null });
  const assets = names.map((name, index) => ({ id: 100 + index, name, state: 'uploaded', size: apps.find((app) => app.name === name)?.bytes ?? 100 }));
  return { id, html_url: `https://github.com/${REPO}/releases/tag/${TAG}`, body, assets, firstSha: (name) => apps.find((app) => app.name === name).sha256 };
}

describe('publish: a rebuild of a tag that has a published release leaves its files alone', () => {
  const everyName = [...ALL_NAMES, 'SHA256SUMS'];
  const keysOf = (gh) => gh.calls.map((call) => call.key);
  const rowOf = (body, name) => body.split('\n').find((line) => line.startsWith(`| [${name}](`));

  it('a release that holds all eight files gets no upload and no delete of a file or of itself: only its notes are written, the run exits 0 and says so', async () => {
    const release = publishedRelease(everyName);
    const gh = fakeGitHub({ tagRelease: release });
    const { code, lines } = await run({ gh });
    assert.equal(code, 0, lines.join('\n'));
    assert.deepEqual(gh.state.uploads, [], 'no file is uploaded');
    assert.deepEqual(gh.state.deleted, [], 'no file is deleted');
    assert.deepEqual(gh.state.deletedReleases, [], 'the release is not deleted');
    assert.equal(gh.state.created, null, 'no second release and no draft');
    assert.deepEqual(keysOf(gh), [`GET /repos/${REPO}`, `GET /repos/${REPO}/releases`, `GET /repos/${REPO}/releases/tags/${TAG}`, `PATCH /repos/${REPO}/releases/5`]);
    assert.equal(gh.state.patched.draft, false);
    assert.equal(gh.state.patched.name, `AIM ${VERSION}`);
    assert.ok(lines.includes(`the release ${TAG} is published with all its files: they are left as they are, and only its notes are written`), lines.join('\n'));
  });

  it('writes the notes with the published files\' own sizes and hashes in the table, not those of the build that is run again', async () => {
    const release = publishedRelease(everyName);
    const gh = fakeGitHub({ tagRelease: release });
    await run({ gh });
    const { body } = gh.state.patched;
    for (const file of FILES) {
      assert.ok(rowOf(body, file.name).includes(`| 5.0 MB | \`${release.firstSha(file.name)}\` |`), rowOf(body, file.name));
      assert.ok(!body.includes(file.sha256), `${file.name}: the hash of the rebuilt file is not in the notes`);
    }
    assert.ok(body.startsWith('## AIM 1.19\n\nHand-written.'), 'the notes themselves are this run\'s');
  });

  it('adds the Docker section to a published release whose images were published by the rebuild', async () => {
    const gh = fakeGitHub({ tagRelease: publishedRelease(everyName) });
    const { code } = await run({ gh, env: { GHCR_IMAGE: IMAGE_REF } });
    assert.equal(code, 0);
    assert.ok(gh.state.patched.body.includes(`docker pull ${IMAGE_REF}`));
    assert.deepEqual(gh.state.uploads, []);
    assert.deepEqual(gh.state.deleted, []);
  });

  for (const missing of [UPDATE_X64, UPDATE_WINDOWS, UPDATE_ARM64, 'SHA256SUMS', APPIMAGE_ARM64]) {
    it(`a release that lacks only ${missing} gets only that file: nothing is deleted, nothing else is uploaded, no draft is made`, async () => {
      const gh = fakeGitHub({ tagRelease: publishedRelease(everyName.filter((name) => name !== missing)) });
      const { code, lines } = await run({ gh });
      assert.equal(code, 0, lines.join('\n'));
      assert.deepEqual(gh.state.uploads.map((upload) => upload.name), [missing]);
      assert.deepEqual(gh.state.deleted, []);
      assert.deepEqual(gh.state.deletedReleases, []);
      assert.equal(gh.state.created, null);
      assert.deepEqual(keysOf(gh).slice(-2), [`PATCH /repos/${REPO}/releases/5`, `POST /repos/${REPO}/releases/5/assets`]);
      assert.ok(lines.includes(`the release ${TAG} is published without ${missing}: only that file is attached, and the files it has are left as they are`), lines.join('\n'));
    });
  }

  it('says every file a release lacks and uploads them in the release\'s own order, each with its exact bytes', async () => {
    const gh = fakeGitHub({ tagRelease: publishedRelease(everyName.filter((name) => name !== ZIP && name !== UPDATE_X64)) });
    const { code, lines } = await run({ gh });
    assert.equal(code, 0, lines.join('\n'));
    assert.deepEqual(gh.state.uploads.map((upload) => upload.name), [ZIP, UPDATE_X64]);
    assert.ok(gh.state.uploads[0].bytes.equals(zipBytes) && gh.state.uploads[1].bytes.equals(updateX64Bytes));
    assert.ok(lines.includes(`the release ${TAG} is published without ${ZIP} and ${UPDATE_X64}: only those files are attached, and the files it has are left as they are`), lines.join('\n'));
  });

  it('a missing app\'s row in the table is the new file\'s own; the apps the release has keep their published rows', async () => {
    const release = publishedRelease(everyName.filter((name) => name !== ZIP));
    const gh = fakeGitHub({ tagRelease: release });
    await run({ gh });
    const { body } = gh.state.patched;
    assert.ok(rowOf(body, ZIP).includes(`\`${sha256Of(zipBytes)}\``), 'the zip that goes up is listed with its own hash');
    assert.ok(rowOf(body, INSTALLER).includes(`\`${release.firstSha(INSTALLER)}\``), 'the installer that stays is listed with its published hash');
  });

  it('an upload that fails leaves the published release as it was: no file is deleted, no draft is made, the release is not deleted, the exit is 1', async () => {
    const gh = fakeGitHub({ tagRelease: publishedRelease(everyName.filter((name) => name !== UPDATE_X64)), fail: { [`POST /repos/${REPO}/releases/5/assets`]: 500 } });
    const { code, lines } = await run({ gh });
    assert.equal(code, 1, lines.join('\n'));
    assert.deepEqual(gh.state.deleted, []);
    assert.deepEqual(gh.state.deletedReleases, []);
    assert.equal(gh.state.created, null);
    assert.ok(!keysOf(gh).some((key) => key.startsWith('DELETE')), keysOf(gh).join(' | '));
    assert.match(lines.join('\n'), /GitHub release FAILED: GitHub POST .*\/releases\/5\/assets answered 500/);
  });

  describe('an asset whose upload did not finish', () => {
    /** The release with every file, except that the asset of `name` is in `state` (GitHub leaves an asset of the name with no bytes when an upload fails or is killed): `{ release, id }`. */
    const withUnfinished = (name, state, size = 0) => {
      const release = publishedRelease(everyName);
      const asset = release.assets.find((candidate) => candidate.name === name);
      Object.assign(asset, { state, size });
      return { release, id: String(asset.id) };
    };

    for (const state of ['starter', 'open']) {
      it(`deletes the asset of a file that is ${state} and attaches the file, and touches nothing else`, async () => {
        const { release, id } = withUnfinished(UPDATE_X64, state);
        const gh = fakeGitHub({ tagRelease: release });
        const { code, lines } = await run({ gh });
        assert.equal(code, 0, lines.join('\n'));
        assert.deepEqual(gh.state.deleted, [id], 'only the incomplete asset is deleted');
        assert.deepEqual(gh.state.uploads.map((upload) => upload.name), [UPDATE_X64]);
        assert.deepEqual(gh.state.deletedReleases, []);
        assert.equal(gh.state.created, null);
        const keys = keysOf(gh);
        assert.ok(keys.indexOf(`DELETE /repos/${REPO}/releases/assets/${id}`) < keys.indexOf(`POST /repos/${REPO}/releases/5/assets`), 'the incomplete asset goes before the file is attached');
        assert.ok(lines.includes(`the release ${TAG} has ${UPDATE_X64} as an asset whose upload did not finish (state ${state}), which nobody can download: it is deleted and the file is attached again`), lines.join('\n'));
      });
    }

    it('a complete asset is never deleted, and an unfinished asset of a name that is no file of the release is left alone', async () => {
      const gh = fakeGitHub({ tagRelease: { ...publishedRelease(everyName), assets: [...publishedRelease(everyName).assets, { id: 900, name: 'notes.txt', state: 'starter', size: 0 }] } });
      const { code } = await run({ gh });
      assert.equal(code, 0);
      assert.deepEqual(gh.state.deleted, []);
      assert.deepEqual(gh.state.uploads, []);
    });

    it('fails and names the file when the unfinished asset cannot be deleted, and never attaches a second asset under that name', async () => {
      const { release, id } = withUnfinished(UPDATE_X64, 'starter');
      const gh = fakeGitHub({ tagRelease: release, fail: { [`DELETE /repos/${REPO}/releases/assets/${id}`]: 500 } });
      const { code, lines } = await run({ gh });
      assert.equal(code, 1, lines.join('\n'));
      assert.deepEqual(gh.state.uploads, [], 'nothing is attached');
      assert.ok(lines.some((line) => line.startsWith('GitHub release FAILED: ') && line.includes(UPDATE_X64) && line.includes('could not be deleted')), lines.join('\n'));
      const refused = fakeGitHub({ tagRelease: release, fail: { [`DELETE /repos/${REPO}/releases/assets/${id}`]: 403 } });
      const second = await run({ gh: refused });
      assert.equal(second.code, 1, 'a refusal after the notes were written is a failure, not a skip');
      assert.deepEqual(refused.state.uploads, []);
    });

    it('does not let the table claim a file people cannot download: an unfinished app is listed with the new file\'s own size and hash, the others keep theirs', async () => {
      const { release } = withUnfinished(ZIP, 'starter');
      const gh = fakeGitHub({ tagRelease: release });
      await run({ gh });
      const { body } = gh.state.patched;
      assert.ok(rowOf(body, ZIP).includes(`\`${sha256Of(zipBytes)}\``), rowOf(body, ZIP));
      assert.ok(rowOf(body, INSTALLER).includes(`\`${release.firstSha(INSTALLER)}\``));
    });

    it('a release that says "uploaded" with no bytes at all is not a table it can write: its notes are left as they are', async () => {
      const { release } = withUnfinished(ZIP, 'uploaded', 0);
      const gh = fakeGitHub({ tagRelease: release });
      const { code } = await run({ gh });
      assert.equal(code, 0);
      assert.ok(!('body' in gh.state.patched));
      assert.deepEqual(gh.state.deleted, [], 'a complete asset is never deleted');
    });
  });

  it('a body whose table cannot be read is left as it is, and the files are still left alone', async () => {
    const release = { ...publishedRelease(everyName), body: 'notes somebody wrote by hand, with no table' };
    const gh = fakeGitHub({ tagRelease: release });
    const { code, lines } = await run({ gh });
    assert.equal(code, 0, lines.join('\n'));
    assert.ok(!('body' in gh.state.patched), 'no body is sent');
    assert.deepEqual(gh.state.uploads, []);
    assert.ok(lines.includes(`the release ${TAG} has a download table that cannot be read: its notes are left as they are`), lines.join('\n'));
  });

  it('a release with no files at all is filled in as a whole: every file goes up, still with nothing deleted', async () => {
    const gh = fakeGitHub({ tagRelease: publishedRelease([]) });
    const { code } = await run({ gh });
    assert.equal(code, 0);
    assert.deepEqual(gh.state.uploads.map((upload) => upload.name), everyName);
    assert.deepEqual(gh.state.deleted, []);
    assert.ok(gh.state.patched.body.includes(sha256Of(installerBytes)), 'every app is new, so the table is this build\'s');
  });

  it('the previous release is not itself', async () => {
    const gh = fakeGitHub({ tagRelease: publishedRelease(everyName), releases: [{ tag_name: TAG }, { tag_name: 'v1.18.6' }] });
    const { git } = await run({ gh });
    assert.ok(git.calls.some((c) => c.includes('v1.18.6..refs/tags/')));
  });
});

describe('publish: a draft until every file is on it', () => {
  const assets = (id) => `POST /repos/${REPO}/releases/${id}/assets`;
  const keysOf = (gh) => gh.calls.map((call) => call.key);

  it('makes its calls in this order for a new release: find, create the draft, attach each file and SHA256SUMS, publish', async () => {
    const { code, gh, lines } = await run();
    assert.equal(code, 0, lines.join('\n'));
    assert.deepEqual(keysOf(gh), [
      `GET /repos/${REPO}`,
      `GET /repos/${REPO}/releases`,
      `GET /repos/${REPO}/releases/tags/${TAG}`,
      `POST /repos/${REPO}/releases`,
      ...Array.from({ length: 8 }, () => assets(77)),
      `PATCH /repos/${REPO}/releases/77`,
    ]);
    assert.deepEqual(gh.state.uploads.map((u) => u.name), [...ALL_NAMES, 'SHA256SUMS']);
    assert.ok(lines.some((line) => line === `created the draft release ${TAG}`), lines.join('\n'));
  });

  it('makes its calls in this order for a re-run on a release that is already published and whole: find it, write its notes, and nothing else', async () => {
    const gh = fakeGitHub({ tagRelease: publishedRelease([...ALL_NAMES, 'SHA256SUMS']) });
    const { code, lines } = await run({ gh });
    assert.equal(code, 0, lines.join('\n'));
    assert.deepEqual(keysOf(gh), [
      `GET /repos/${REPO}`,
      `GET /repos/${REPO}/releases`,
      `GET /repos/${REPO}/releases/tags/${TAG}`,
      `PATCH /repos/${REPO}/releases/5`,
    ]);
    assert.equal(gh.state.created, null, 'no draft is made');
    assert.equal(gh.state.published, null, 'and nothing is published again');
    assert.ok(lines.some((line) => line === `GitHub release published: https://github.com/${REPO}/releases/tag/${TAG}`));
  });

  it('makes its calls in this order when an upload fails: the draft is deleted, nothing is published, and the exit is 1', async () => {
    const gh = fakeGitHub({ fail: { [assets(77)]: 500 } });
    const { code, lines } = await run({ gh });
    assert.equal(code, 1);
    assert.deepEqual(keysOf(gh), [
      `GET /repos/${REPO}`,
      `GET /repos/${REPO}/releases`,
      `GET /repos/${REPO}/releases/tags/${TAG}`,
      `POST /repos/${REPO}/releases`,
      assets(77),
      `DELETE /repos/${REPO}/releases/77`,
    ]);
    assert.deepEqual(gh.state.deletedReleases, ['77']);
    assert.equal(gh.state.published, null);
    assert.match(lines.join('\n'), /GitHub release FAILED: GitHub POST .*\/releases\/77\/assets answered 500/);
    assert.ok(lines.some((line) => line === `the draft release ${TAG} was deleted: nothing is published`), lines.join('\n'));
  });

  it('deletes the draft when the publish itself fails, after every file is on it', async () => {
    const gh = fakeGitHub({ fail: { [`PATCH /repos/${REPO}/releases/77`]: 500 } });
    const { code, lines } = await run({ gh });
    assert.equal(code, 1);
    assert.equal(gh.state.uploads.length, 8, 'every file went up first');
    assert.deepEqual(keysOf(gh).slice(-3), [`PATCH /repos/${REPO}/releases/77`, `GET /repos/${REPO}/releases/77`, `DELETE /repos/${REPO}/releases/77`], 'GitHub is asked whether the release is still a draft before it is deleted');
    assert.match(lines.join('\n'), /GitHub release FAILED: GitHub PATCH .*\/releases\/77 answered 500/);
    assert.ok(lines.some((line) => line.startsWith(`the draft release ${TAG} was deleted`)));
  });

  describe('when the publish\'s own answer is lost', () => {
    const publishFails = { [`PATCH /repos/${REPO}/releases/77`]: 500 };
    const tail = (gh, n) => gh.calls.map((call) => call.key).slice(-n);

    it('asks GitHub before it deletes anything: a release that is still a draft is deleted, as when the publish fails for good', async () => {
      const gh = fakeGitHub({ fail: publishFails, releaseNow: { id: 77, draft: true } });
      const { code } = await run({ gh });
      assert.equal(code, 1);
      assert.deepEqual(tail(gh, 3), [`PATCH /repos/${REPO}/releases/77`, `GET /repos/${REPO}/releases/77`, `DELETE /repos/${REPO}/releases/77`]);
      assert.deepEqual(gh.state.deletedReleases, ['77']);
    });

    it('keeps a release that GitHub shows published: every file was attached before the publish, so it logs the link, says the answer was lost, deletes nothing and exits 0', async () => {
      const html = `https://github.com/${REPO}/releases/tag/${TAG}`;
      const gh = fakeGitHub({ fail: publishFails, releaseNow: { id: 77, draft: false, html_url: html } });
      const { code, lines } = await run({ gh });
      assert.equal(code, 0, lines.join('\n'));
      assert.deepEqual(tail(gh, 2), [`PATCH /repos/${REPO}/releases/77`, `GET /repos/${REPO}/releases/77`]);
      assert.equal(gh.state.uploads.length, 8, 'every file was on it');
      assert.deepEqual(gh.state.deletedReleases, []);
      const said = lines.findIndex((line) => line.startsWith(`the publish of the release ${TAG} was not answered (GitHub PATCH `) && line.endsWith('but GitHub shows it published'));
      assert.ok(said >= 0, lines.join('\n'));
      assert.equal(lines[said + 1], `GitHub release published: ${html}`);
    });

    it('deletes nothing when it cannot ask: it says so, leaves the draft for the next run, and exits 1 with the publish\'s failure', async () => {
      const gh = fakeGitHub({ fail: { ...publishFails, [`GET /repos/${REPO}/releases/77`]: 500 } });
      const { code, lines } = await run({ gh });
      assert.equal(code, 1);
      assert.deepEqual(tail(gh, 2), [`PATCH /repos/${REPO}/releases/77`, `GET /repos/${REPO}/releases/77`]);
      assert.deepEqual(gh.state.deletedReleases, []);
      assert.ok(lines.some((line) => line.startsWith(`the draft release ${TAG} could not be checked (GitHub GET `) && line.endsWith('the next run deletes it if it is still a draft')), lines.join('\n'));
      assert.ok(lines.some((line) => /^GitHub release FAILED: GitHub PATCH .*\/releases\/77 answered 500/.test(line)), lines.join('\n'));
    });

    it('does not ask when an upload failed: that draft is deleted at once, with no look at it', async () => {
      const gh = fakeGitHub({ fail: { [assets(77)]: 500 } });
      await run({ gh });
      assert.ok(!gh.calls.some((call) => call.key === `GET /repos/${REPO}/releases/77`));
    });
  });

  it('says so when the draft cannot be deleted either, and still exits 1', async () => {
    const gh = fakeGitHub({ fail: { [assets(77)]: 500, [`DELETE /repos/${REPO}/releases/77`]: 500 } });
    const { code, lines } = await run({ gh });
    assert.equal(code, 1);
    assert.ok(lines.some((line) => line.startsWith('GitHub release FAILED: ')));
    assert.ok(lines.some((line) => line.startsWith(`the draft release ${TAG} could not be deleted (GitHub DELETE `) && line.endsWith('the next run deletes it')), lines.join('\n'));
    assert.equal(gh.state.published, null);
  });

  it('deletes the drafts of this tag that an interrupted run left, before it makes its own, and touches no other release', async () => {
    const releases = [
      { id: 31, draft: true, tag_name: TAG },
      { id: 32, draft: true, tag_name: 'v1.19.99' },
      { id: 33, draft: true, tag_name: TAG },
      { id: 34, draft: false, tag_name: 'v1.18.6' },
    ];
    const gh = fakeGitHub({ releases });
    const { code, lines } = await run({ gh });
    assert.equal(code, 0, lines.join('\n'));
    const keys = keysOf(gh);
    assert.deepEqual(keys.slice(3, 6), [`DELETE /repos/${REPO}/releases/31`, `DELETE /repos/${REPO}/releases/33`, `POST /repos/${REPO}/releases`]);
    assert.deepEqual(gh.state.deletedReleases, ['31', '33']);
    assert.ok(lines.includes(`deleted the draft release ${TAG} (31) that an earlier run left`), lines.join('\n'));
    assert.ok(lines.includes(`deleted the draft release ${TAG} (33) that an earlier run left`));
    assert.equal(gh.state.created.draft, true);
  });

  it('does not take a draft of another tag for the previous release', async () => {
    const gh = fakeGitHub({ releases: [{ id: 40, draft: true, tag_name: 'v1.19.25' }, { id: 41, draft: false, tag_name: 'v1.19.20' }] });
    const { git } = await run({ gh });
    assert.ok(git.calls.some((call) => call.endsWith('v1.19.20..refs/tags/v1.19.26')), git.calls.join(' | '));
  });

  it('deletes a stale draft next to a published release of the tag as well, then updates the published one', async () => {
    const gh = fakeGitHub({ releases: [{ id: 31, draft: true, tag_name: TAG }], tagRelease: { id: 5, assets: [] } });
    const { code } = await run({ gh });
    assert.equal(code, 0);
    assert.deepEqual(gh.state.deletedReleases, ['31']);
    assert.ok(keysOf(gh).indexOf(`DELETE /repos/${REPO}/releases/31`) < keysOf(gh).indexOf(`PATCH /repos/${REPO}/releases/5`));
    assert.equal(gh.state.created, null);
  });

  it('logs every stale draft\'s outcome in list order, a refused one with its reason, and keeps the exit code of the first failure', async () => {
    const releases = [{ id: 31, draft: true, tag_name: TAG }, { id: 33, draft: true, tag_name: TAG }];
    const refused = fakeGitHub({ releases, fail: { [`DELETE /repos/${REPO}/releases/31`]: 403 } });
    const first = await run({ gh: refused });
    assert.equal(first.code, 3, 'a refusal with nothing written is still a skip');
    assert.deepEqual(refused.state.deletedReleases, ['33']);
    const lines = first.lines;
    const refusedAt = lines.findIndex((line) => line.startsWith(`the draft release ${TAG} (31) that an earlier run left could not be deleted (GitHub DELETE `));
    assert.ok(refusedAt >= 0, lines.join('\n'));
    assert.equal(lines[refusedAt + 1], `deleted the draft release ${TAG} (33) that an earlier run left`, 'in the order of the list');
    assert.equal(refused.state.created, null);
    const broken = fakeGitHub({ releases, fail: { [`DELETE /repos/${REPO}/releases/33`]: 500 } });
    const second = await run({ gh: broken });
    assert.equal(second.code, 1, 'a failure that is no refusal is a failure');
    assert.ok(second.lines.includes(`deleted the draft release ${TAG} (31) that an earlier run left`));
    assert.ok(second.lines.some((line) => line.startsWith(`the draft release ${TAG} (33) that an earlier run left could not be deleted`)));
  });

  it('a refusal to delete a stale draft, before anything was written, is a skip: nothing is created', async () => {
    const gh = fakeGitHub({ releases: [{ id: 31, draft: true, tag_name: TAG }], fail: { [`DELETE /repos/${REPO}/releases/31`]: 403 } });
    const { code, lines } = await run({ gh });
    assert.equal(code, 3);
    assert.match(lines.join('\n'), /SKIPPED: GitHub refused the credential/);
    assert.equal(gh.state.created, null);
    assert.equal(gh.state.uploads.length, 0);
  });

  it('a failure while it has no draft yet (the creation of the draft itself) deletes nothing', async () => {
    const gh = fakeGitHub({ fail: { [`POST /repos/${REPO}/releases`]: 500 } });
    const { code } = await run({ gh });
    assert.equal(code, 1);
    assert.deepEqual(gh.state.deletedReleases, []);
  });
});

describe('publish: skipped, not failed', () => {
  it('with no token it says so and exits 3 without calling GitHub', async () => {
    const gh = fakeGitHub();
    const { code, lines } = await run({ env: { GITHUB_TOKEN: '' }, gh });
    assert.equal(code, 3);
    assert.match(lines.join('\n'), /SKIPPED: no GitHub token/);
    assert.equal(gh.calls.length, 0);
  });

  for (const status of [401, 403, 404]) {
    it(`when GitHub answers ${status} to the repository it exits 3 and creates nothing`, async () => {
      const gh = fakeGitHub({ fail: { [`GET /repos/${REPO}`]: status } });
      const { code, lines } = await run({ gh });
      assert.equal(code, 3);
      assert.match(lines.join('\n'), /SKIPPED: GitHub refused the credential/);
      assert.equal(gh.state.created, null);
      assert.equal(gh.state.uploads.length, 0);
    });
  }

  it('a token that cannot push (the repository says so) is a refusal too', async () => {
    const { code } = await run({ gh: fakeGitHub({ repo: { permissions: { push: false } } }) });
    assert.equal(code, 3);
  });

  it('a refusal at the creation of the release is a skip as well', async () => {
    const { code, gh } = await run({ gh: fakeGitHub({ fail: { [`POST /repos/${REPO}/releases`]: 403 } }) });
    assert.equal(code, 3);
    assert.equal(gh.state.uploads.length, 0);
  });

  it('a refusal AFTER the release was written is a failure, not a skip: a 403 on an upload to a new draft, a 403 on an upload to a published release', async () => {
    const created = await run({ gh: fakeGitHub({ fail: { [`POST /repos/${REPO}/releases/77/assets`]: 403 } }) });
    assert.equal(created.code, 1);
    assert.match(created.lines.join('\n'), /FAILED/);
    assert.ok(!/SKIPPED/.test(created.lines.join('\n')));
    assert.deepEqual(created.gh.state.deletedReleases, ['77'], 'a refusal after the draft was made takes the draft back too');
    const existing = publishedRelease([ZIP, APPIMAGE_X64, APPIMAGE_ARM64, UPDATE_WINDOWS, UPDATE_X64, UPDATE_ARM64, 'SHA256SUMS']);
    const updated = await run({ gh: fakeGitHub({ tagRelease: existing, fail: { [`POST /repos/${REPO}/releases/5/assets`]: 403 } }) });
    assert.equal(updated.code, 1);
    const patch = await run({ gh: fakeGitHub({ tagRelease: existing, fail: { [`PATCH /repos/${REPO}/releases/5`]: 403 } }) });
    assert.equal(patch.code, 3, 'a refused update writes nothing, so it is still a skip');
  });

  it('only main publishes: another branch exits 3 before it calls GitHub', async () => {
    const gh = fakeGitHub();
    const { code, lines } = await run({ env: { BRANCH_NAME: 'sprint-19/desktop' }, gh });
    assert.equal(code, 3);
    assert.match(lines.join('\n'), /not main/);
    assert.equal(gh.calls.length, 0);
  });
});

describe('publish: failed', () => {
  it('a server error from GitHub is a failure (exit 1) that names the call and the status', async () => {
    const { code, lines } = await run({ gh: fakeGitHub({ fail: { [`GET /repos/${REPO}/releases`]: 500 } }) });
    assert.equal(code, 1);
    assert.match(lines.join('\n'), /FAILED: GitHub GET .*\/releases answered 500/);
  });

  it('a missing AppImage fails before anything is written to GitHub, whichever of the two is missing, and so does an empty one', async () => {
    for (const disk of [fakeDisk({ without: [APPIMAGE_X64] }), fakeDisk({ without: [APPIMAGE_ARM64] }), fakeDisk({ without: [APPIMAGE_X64, APPIMAGE_ARM64] }), fakeDisk({ empty: [APPIMAGE_ARM64] })]) {
      const gh = fakeGitHub();
      const { code, lines } = await run({ gh, disk });
      assert.equal(code, 1);
      assert.match(lines.join('\n'), /GitHub release FAILED: /);
      assert.equal(gh.calls.length, 0, 'GitHub was not called');
    }
    const empty = await run({ disk: fakeDisk({ empty: [APPIMAGE_X64] }) });
    assert.ok(empty.lines.includes(`GitHub release FAILED: ${APPIMAGE_X64} is empty`), empty.lines.join('\n'));
  });

  it('a SHA256SUMS that lists the Windows pair alone, or has a wrong sum for an AppImage, fails before anything is written, and says it is about the seven files', async () => {
    const old = checksumsText(FILES.slice(0, 2));
    const wrong = checksumsText(ALL_FILES).replace(FILES[2].sha256, FILES[3].sha256);
    for (const sums of [old, wrong]) {
      const gh = fakeGitHub();
      const { code, lines } = await run({ gh, disk: fakeDisk({ sums }) });
      assert.equal(code, 1);
      assert.match(lines.join('\n'), /SHA256SUMS does not match the seven files in aim-desktop/);
      assert.equal(gh.calls.length, 0);
    }
  });

  it('a missing installer, an empty notes file or a SHA256SUMS that disagrees with the files fails before anything is written to GitHub', async () => {
    for (const disk of [fakeDisk({ notes: '  \n' }), fakeDisk({ sums: `${'0'.repeat(64)}  ${INSTALLER}\n` })]) {
      const gh = fakeGitHub();
      const { code } = await run({ gh, disk });
      assert.equal(code, 1);
      assert.equal(gh.calls.length, 0, 'GitHub was not called');
    }
    const gh = fakeGitHub();
    assert.equal((await run({ gh, disk: fakeDisk({ without: [INSTALLER] }) })).code, 1);
    assert.equal(gh.calls.length, 0);
  });

  it('a bad VERSION is a usage error (exit 2)', async () => {
    assert.equal((await run({ env: { VERSION: '1.19' } })).code, 2);
    assert.equal((await run({ env: { VERSION: '' } })).code, 2);
  });
});

describe('publish: with the real file system and a real fetch, the upload of a release file is a stream with its exact length', () => {
  // Nothing of GitHub is called: the API answers come from the fake, and the upload host is replaced by a server of this test on the loopback address (the real fetch sends the real request to it).

  it('sends each file with Content-Length of its size, the bytes it has, and SHA256SUMS from the same hashes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-github-release-'));
    const received = [];
    const server = http.createServer((request, response) => {
      const parts = [];
      request.on('data', (part) => parts.push(part));
      request.on('end', () => {
        received.push({ name: new URLSearchParams(request.url.split('?')[1]).get('name'), length: request.headers['content-length'], chunked: request.headers['transfer-encoding'], bytes: Buffer.concat(parts) });
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    try {
      await mkdir(path.join(root, 'aim-desktop'), { recursive: true });
      await mkdir(path.join(root, 'docs', 'release-notes'), { recursive: true });
      await writeFile(path.join(root, 'docs', 'release-notes', '1.19.md'), '## AIM 1.19\n\nHand-written.\n');
      // sizes that are not a multiple of a stream's chunk (64 KiB), the biggest a few chunks long
      const real = new Map([[INSTALLER, randomBytes(150_000)], [ZIP, randomBytes(70_001)], [APPIMAGE_X64, randomBytes(3)], [APPIMAGE_ARM64, randomBytes(200_000)], [UPDATE_WINDOWS, randomBytes(300)], [UPDATE_X64, randomBytes(1)], [UPDATE_ARM64, randomBytes(65_536)]]);
      await Promise.all([...real].map(([name, bytes]) => writeFile(path.join(root, 'aim-desktop', name), bytes)));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); // NOSONAR S1313: the test's own loopback server
      const { address, port } = server.address();
      const gh = fakeGitHub();
      // the upload host is the server of this test: the same address with the scheme, host and port of the server
      const toServer = (url) => {
        const target = new URL(url);
        target.protocol = 'http:';
        target.hostname = address;
        target.port = String(port);
        return target;
      };
      const fetch = (url, init) => (new URL(url).host === 'uploads.github.com' ? globalThis.fetch(toServer(url), init) : gh.fetch(url, init));
      const lines = [];
      const code = await publish({ env: { VERSION, GITHUB_TOKEN: TOKEN, BRANCH_NAME: 'main' }, root, fetch, git: fakeGit().git, readFile: readFromDisk, log: (line) => lines.push(line) });
      assert.equal(code, 0, lines.join('\n'));
      assert.deepEqual(received.map((r) => r.name), [...ALL_NAMES, 'SHA256SUMS']);
      for (const r of received.slice(0, 7)) {
        assert.ok(r.bytes.equals(real.get(r.name)), `${r.name}: the bytes the server got are the file's`);
        assert.equal(r.length, String(real.get(r.name).length), `${r.name}: Content-Length is the file's size`);
        assert.equal(r.chunked, undefined, `${r.name}: not sent chunked`);
      }
      const sums = received[7];
      assert.equal(sums.length, String(sums.bytes.length));
      assert.equal(sums.bytes.toString(), checksumsText([...real].map(([name, bytes]) => ({ name, sha256: sha256Of(bytes) }))));
      assert.ok(lines.some((line) => line.startsWith(`attached ${APPIMAGE_ARM64} (0.2 MB in `)), lines.join('\n'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
});
