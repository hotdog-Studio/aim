// scripts/github-release.mjs — the GitHub release of a main build (docs/versioning.md, "The GitHub release").
//
//   VERSION=1.19.26 GITHUB_TOKEN=... node scripts/github-release.mjs
//
// After the git tag v<VERSION> is pushed and the release folder (aim-desktop/: the Windows installer and zip, the two Linux AppImages, x64 and arm64, and the three update files the desktop apps read to update themselves) is on the controller, this publishes
// the release "AIM <VERSION>" of that tag: a body made of the hand-written "what's new" for the minor (docs/release-notes/1.<minor>.md), a download table with the size and SHA-256 of each of the four apps (the update files have no row), the install and upgrade
// notes, a link to CHANGELOG.md at the tag and the commits since the previous release in a collapsed list. A new release has the seven files and SHA256SUMS attached, in that order; a run on a release that is already published attaches only the files it lacks (see below). Each attachment says its size and how long its upload took:
// those lines are how the one bound the Jenkinsfile puts around this script is checked against what the uploads really cost.
//
// A new release is made as a DRAFT, which nobody sees and no updater reads, and is published only after every file is on it: a release that people or an updater could find with a file missing would be worse than none. A failure after the draft exists
// and before the publish deletes the draft (and says so, or says that it could not). A stop of the whole script (the stage's time bound) leaves the draft, and the next run deletes the drafts of its tag before it makes its own. A release of the tag that is already
// published (a rebuild after a full success) is found by its tag and its files are never replaced or deleted: people and updaters already hold them, and an update file must keep naming the program it was made with. Only its notes are written again (the
// download table keeps the published files' own sizes and hashes), and a file that it lacks is attached, that file alone (an asset of a file's name whose upload did not finish, which has no bytes to download, is the one thing deleted: it counts as a missing file). So running it again is safe, and a repair run (the images, the wiki) does not upload the release again.
//
// Environment: VERSION (what scripts/ci-version.sh printed), GITHUB_TOKEN (a token that may write the repository's releases; read here and never printed), GITHUB_REPOSITORY
// (owner/name, default hotdog-Studio/aim), BRANCH_NAME (when set, only `main` publishes) and GHCR_IMAGE (the Jenkinsfile sets it to ghcr.io/hotdog-studio/aim:<VERSION> only when scripts/ci-ghcr.mjs
// published the images for this release: the notes then have a "Docker" section with the pull; any other value is said and ignored, and without it the notes say no image is published).
// Exit codes: 0 published; 1 failed (the files, the notes or GitHub's answer are wrong; a draft that was made is deleted); 2 a bad command line or VERSION; 3 SKIPPED, with the reason on stdout:
// no token, or GitHub refused it (401, 403 or 404 before the release was written), or the branch is not main. A refusal after the release was created or updated (a file's upload, say) is a failure (1). A skip is not a failure: the tag, the images and the archive are the release, this is its notice.
//
// The release files are big (about 1.5 GB for the seven, which only a new release uploads; a run on a published release uploads just what is missing, often nothing) and this runs on the build controller, so no release file is ever held whole: each one's size and SHA-256 are taken as a stream before anything is written to GitHub,
// and each is uploaded from a read stream with its exact Content-Length, one after the other, so the memory it needs is the buffers of a few streams (the seven hashes together, then one upload), not the files. Only the notes and SHA256SUMS (small) are read whole.
//
// The pure functions (`notesPath`, `fileTable`, `commitLines`, `buildBody`, `sha256Of`, `checksumsText`) are tested without any network; `publish` takes `fetch`, `git`, `readFile` (small files), `disk` (the release files: `size`, `hash`, `open`), `now` and `log`
// as parameters, so scripts/github-release.test.mjs drives it with fakes: the real GitHub API is never called by a test.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import console from 'node:console';
import { createReadStream } from 'node:fs';
import { readFile as readFileFromDisk, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { git as runGit } from './git.mjs';
import { artifactNames, DESKTOP_FOLDER, SUMS_FILE, sumsText } from './ci-desktop.mjs';
import { hashFile } from './tools-download.mjs';

export const DEFAULT_REPOSITORY = 'hotdog-Studio/aim';
/** The tag whose commits a first release lists from: the last version `main` carried before 1.19 (used only when GitHub has no earlier release). */
export const FIRST_PREVIOUS_TAG = 'v1.18.6';
/** GitHub refuses a release body over 125,000 characters; the body is cut to this, leaving room for the text of the cut. */
export const BODY_LIMIT = 125000;
const BODY_BUDGET = 120000;
const VERSION_FORM = /^(\d+)\.(\d+)\.(\d+)$/;
const SHA256_FORM = /^[0-9a-f]{64}$/;
export const EXIT_PUBLISHED = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_SKIPPED = 3;

/** GitHub said no to the token (or the repository is not visible to it): the release is skipped, not failed. */
export class RefusedError extends Error {}

/** `docs/release-notes/1.<minor>.md` for a version, or a thrown message when it is not MAJOR.MINOR.PATCH. */
export function notesPath(version) {
  const match = VERSION_FORM.exec(version ?? '');
  if (match === null) throw new Error(`'${version}' is not MAJOR.MINOR.PATCH`);
  return `docs/release-notes/${match[1]}.${match[2]}.md`;
}

/** The SHA-256 of some bytes, lower-case hex. */
export function sha256Of(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The text of SHA256SUMS for `files` (`{ name, sha256 }`): the format scripts/ci-desktop.mjs writes (`<sha256>  <name>`, sorted, LF). */
export function checksumsText(files) {
  return sumsText(files.map(({ name, sha256 }) => ({ name, sha256 })));
}

/** Megabytes of 1,048,576 bytes with one decimal: `312.4 MB`. */
export function megabytes(bytes) {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** The download table: file (a link to the attached file), size, SHA-256. */
export function fileTable({ repository, tag, files }) {
  const rows = files.map(({ name, bytes, sha256 }) => `| [${name}](https://github.com/${repository}/releases/download/${tag}/${name}) | ${megabytes(bytes)} | \`${sha256}\` |`);
  return ['| File | Size | SHA-256 |', '| --- | --- | --- |', ...rows].join('\n');
}

/** One commit as a list line. A subject is text, not markup: `<`, `>` and `|` are escaped, and an @name gets a zero-width space so that it notifies nobody. */
export function commitLine({ subject, sha }) {
  const safe = subject
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', String.raw`\|`)
    .replaceAll(/@(?=[\w-])/g, '@​');
  return `- ${safe} (${sha})`;
}

/** The commits of `git log --format=%h<TAB>%s`: `[{ sha, subject }]`, newest first, blank lines dropped. */
export function parseCommits(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line !== '')
    .map((line) => {
      const tab = line.indexOf('\t');
      return tab === -1 ? { sha: line, subject: '' } : { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
    });
}

/** The "Docker" section of a release whose images were published: the pull of this version's tag, the two architectures, and where to read how to run it. */
function dockerSection({ image, blob }) {
  return [
    '## Docker',
    `\`\`\`\ndocker pull ${image}\n\`\`\``,
    `The image runs on linux/amd64 and linux/arm64 (a Raspberry Pi 5, for one): one tag, and Docker picks the one for your machine. [docs/deploy.md](${blob}/docs/deploy.md) has the compose file and what each version changes, and [docs/operations.md](${blob}/docs/operations.md) has running AIM.`,
  ].join('\n\n');
}

/**
 * The body of the release, in this order: the what's-new text, `## Download`, `## Install and upgrade`, `## Docker` (only when `image` is given: the published image's tag), `## Changes` (CHANGELOG link, compare link, the commits in a collapsed
 * list). `commits` is null when the previous tag is not in this checkout (then the list is left out and the compare link is the way to them). The commit list is cut so that the
 * body stays under GitHub's limit: the cut says how many are left.
 */
export function buildBody({ repository, version, previousTag, whatsNew, files, commits, image }) {
  const tag = `v${version}`;
  const blob = `https://github.com/${repository}/blob/${tag}`;
  const { installer, appImageX64 } = artifactNames(version);
  const head = [
    whatsNew.trim(),
    [
      '## Download',
      fileTable({ repository, tag, files }),
      `The installer is not signed yet: Windows shows "Windows protected your PC". Choose **More info**, then **Run anyway**. To check a download, compare its SHA-256 with the table, or put \`${SUMS_FILE}\` beside the files and run \`sha256sum -c ${SUMS_FILE}\` (or \`Get-FileHash <file>\` in PowerShell).`,
    ].join('\n\n'),
    [
      '## Install and upgrade',
      `- **Windows:** run \`${installer}\`. It installs for your account only, with no administrator prompt, and a newer installer upgrades AIM in place: it asks a running AIM to quit and waits for the file being copied. Your settings and catalogue stay. The zip is the same app as a folder: unzip it anywhere you can write and run \`AIM.exe\`.`,
      `- **Linux (x64 or arm64):** download \`${appImageX64}\` (or \`-linux-arm64\`), make it executable (\`chmod +x\`) and run it. It runs on Ubuntu 22.04 or newer, or any Linux at least as new.`,
      ...(image ? [] : [`- **Docker (Linux):** no prebuilt image is published: build and run it from a clone at this tag, see [docs/deploy.md](${blob}/docs/deploy.md) (the section "Upgrading" has what each version changes) and [docs/operations.md](${blob}/docs/operations.md) for running AIM.`]),
    ].join('\n\n'),
    ...(image ? [dockerSection({ image, blob })] : []),
  ].join('\n\n');
  const links = [`The full history is in [CHANGELOG.md](${blob}/CHANGELOG.md).`];
  if (previousTag) links.push(`[Compare ${previousTag}...${tag}](https://github.com/${repository}/compare/${previousTag}...${tag}).`);
  const changes = `## Changes\n\n${links.join(' ')}`;
  if (commits === null) {
    return `${head}\n\n${changes}\n`;
  }
  if (commits.length === 0) return `${head}\n\n${changes}\n\nNo commits since ${previousTag}.\n`;

  const open = (count) => `<details><summary>${count} commit${count === 1 ? '' : 's'}</summary>\n\n`;
  const more = (left) => (left > 0 ? `- … and ${left} more (see the compare link)\n` : '');
  const close = (left) => `${more(left)}\n</details>\n`;
  const lines = commits.map((commit) => commitLine(commit));
  const frame = `${head}\n\n${changes}\n\n`;
  let used = frame.length + open(commits.length).length + close(commits.length).length;
  const kept = [];
  for (const line of lines) {
    if (used + line.length + 1 > BODY_BUDGET) break;
    kept.push(line);
    used += line.length + 1;
  }
  return `${frame}${open(commits.length)}${kept.join('\n')}${kept.length > 0 ? '\n' : ''}${close(commits.length - kept.length)}`;
}

/** A body that is a stream (a Buffer, a string or nothing is not). */
const isStream = (body) => body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body) && typeof body[Symbol.asyncIterator] === 'function';

// One call of GitHub's REST API. `allow` lists statuses that are an answer (null is returned); 401, 403 and 404 otherwise mean the token cannot do this (RefusedError); any other
// status that is not a success is a failure. The token is in the header only: no message names it.
async function call({ fetch, token }, url, { method = 'GET', body, type, length, allow = [] } = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'aim-ci',
  };
  if (type) headers['Content-Type'] = type;
  // a body with a length is sent as that many bytes, not chunked (GitHub's upload wants it); a stream is sent half-duplex, as fetch requires
  if (length !== undefined) headers['Content-Length'] = String(length);
  const answer = await fetch(url, { method, headers, body, ...(isStream(body) ? { duplex: 'half' } : {}) });
  if (allow.includes(answer.status)) return null;
  if (!answer.ok) {
    const where = `GitHub ${method} ${url.split('?')[0]} answered ${answer.status}`;
    if ([401, 403, 404].includes(answer.status)) throw new RefusedError(where);
    throw new Error(`${where}: ${String(await answer.text()).slice(0, 300)}`);
  }
  return answer.status === 204 ? null : answer.json();
}

/** The tag of the newest release other than `tag` (not a draft), or null when there is none. */
export function previousReleaseTag(releases, tag) {
  return releases.find((release) => !release.draft && release.tag_name !== tag)?.tag_name ?? null;
}

/** The real file system of the release files: a size, a SHA-256 made from a stream, and a read stream. */
const REAL_DISK = { size: async (file) => (await stat(file)).size, hash: hashFile, open: (file) => createReadStream(file) };

// The seven files of the release, from the folder: the installer, the zip, the two AppImages and the three update files, each with its size and its SHA-256 (taken from a stream: the seven hashes run together, each a stream of a few 64 KiB pieces, and nothing of a file is kept), and
// SHA256SUMS (the file the archive made, read whole because it is small, or the text made here from those hashes when it is not there).
async function readFiles({ folder, version, readFile, disk }) {
  const names = artifactNames(version);
  const files = await Promise.all(
    names.all.map(async (name) => {
      const file = path.join(folder, name);
      const bytes = await disk.size(file);
      if (bytes === 0) throw new Error(`${name} is empty`);
      return { name, bytes, file, sha256: await disk.hash(file) };
    }),
  );
  const expected = checksumsText(files);
  let sums = expected;
  try {
    sums = Buffer.from(await readFile(path.join(folder, SUMS_FILE))).toString('utf8');
  } catch {
    // not there (the archive step did not run): the same text, made from the bytes read above
  }
  if (sums !== expected) throw new Error(`${SUMS_FILE} does not match the seven files in ${folder}`);
  return { files, sums: Buffer.from(sums) };
}

// The commits `<previousTag>..<tag>` of this checkout, newest first, merges left out; null when the previous tag is not in the checkout.
function commitsBetween({ git, previousTag, tag }) {
  try {
    git(['rev-parse', '-q', '--verify', `refs/tags/${previousTag}^{commit}`]);
    return parseCommits(git(['log', '--no-merges', '--format=%h%x09%s', `${previousTag}..refs/tags/${tag}`]));
  } catch {
    return null;
  }
}

// What stops a release before GitHub is asked: a bad VERSION (exit 2), or a reason to skip (exit 3). Null when it goes on.
function precheck(env, log) {
  const version = env.VERSION ?? '';
  if (!VERSION_FORM.test(version)) {
    log(`github-release: VERSION is not MAJOR.MINOR.PATCH: '${version}'`);
    return EXIT_USAGE;
  }
  if (env.BRANCH_NAME && env.BRANCH_NAME !== 'main') {
    log(`GitHub release SKIPPED: '${env.BRANCH_NAME}' is not main, the only branch that publishes one`);
    return EXIT_SKIPPED;
  }
  if (!env.GITHUB_TOKEN) {
    log('GitHub release SKIPPED: no GitHub token (the GitHub credential is not available to this build)');
    return EXIT_SKIPPED;
  }
  return null;
}

// GHCR_IMAGE when it is exactly this version's tag of ghcr.io/hotdog-studio/aim; anything else is said and ignored (the notes never carry a value they were not meant to).
function imageOf({ env, version, log }) {
  const given = env.GHCR_IMAGE ?? '';
  if (given === '') return null;
  if (given === `ghcr.io/hotdog-studio/aim:${version}`) return given;
  log(`GHCR_IMAGE is not ghcr.io/hotdog-studio/aim:${version}: no Docker section in the notes`);
  return null;
}

// The drafts of this tag in the list of releases: what a run that was stopped before its publish left behind (GitHub never finds a draft by its tag, only in the list).
const draftsOfTag = (releases, tag) => releases.filter((release) => release.draft === true && release.tag_name === tag);

// Deletes the drafts an earlier run left (deleting a release takes its files with it). Every outcome is logged in list order; if any delete failed, the first failure in list order is thrown, so the exit code is the one that failure gives.
async function removeStaleDrafts({ send, api, tag, drafts, log }) {
  const results = await Promise.allSettled(drafts.map((draft) => send(`${api}/releases/${draft.id}`, { method: 'DELETE' })));
  results.forEach((result, index) => {
    const id = drafts[index].id;
    log(result.status === 'fulfilled' ? `deleted the draft release ${tag} (${id}) that an earlier run left` : `the draft release ${tag} (${id}) that an earlier run left could not be deleted (${result.reason.message})`);
  });
  const failed = results.find((result) => result.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
}

// Writes the release and attaches its files. A release of the tag that is already published (found by its tag: GitHub never finds a draft that way) keeps the files it has and gets the ones it lacks; otherwise the drafts that an earlier
// run left are deleted and the release is made through a draft of its own. `fieldsOf(published)` is the release's fields (the published release, or null for a new one). `wrote` is told once something of the release exists. Returns the release as it is published.
async function writeRelease({ send, api, tag, fieldsOf, drafts, attach, wrote, log }) {
  const existing = await send(`${api}/releases/tags/${tag}`, { allow: [404] });
  await removeStaleDrafts({ send, api, tag, drafts, log });
  if (existing === null) return releaseThroughDraft({ send, api, tag, fields: fieldsOf(null), attach, wrote, log });
  const fields = fieldsOf(existing);
  if (!('body' in fields)) log(`the release ${tag} has a download table that cannot be read: its notes are left as they are`);
  const release = await send(`${api}/releases/${existing.id}`, { method: 'PATCH', body: JSON.stringify(fields), type: 'application/json' });
  wrote();
  const assets = existing.assets ?? [];
  const held = new Set(assets.filter((asset) => isUploaded(asset)).map((asset) => asset.name));
  const lacking = await attach(release, held, assets.filter((asset) => !isUploaded(asset)));
  log(lackingLine({ tag, lacking }));
  return release;
}

/** Whether a release asset is a file people can download: GitHub says its upload is complete (`state` is `uploaded`; a failed or killed upload leaves one that is `starter` or `open`, with no bytes). */
const isUploaded = (asset) => asset.state === 'uploaded';

// An asset of a file's name whose upload did not finish has no bytes anyone can download, so it is not one of the release's files: it is deleted (the one asset of a published release that is ever deleted) and the file is attached again.
// A failed delete fails the run naming the file, and nothing is attached under that name. An unfinished asset of any other name is not the script's and is left alone.
async function removeUnfinished({ send, api, tag, unfinished, names, log }) {
  const ours = unfinished.filter((asset) => names.includes(asset.name));
  for (const asset of ours) {
    log(`the release ${tag} has ${asset.name} as an asset whose upload did not finish (state ${asset.state}), which nobody can download: it is deleted and the file is attached again`);
    try {
      await send(`${api}/releases/assets/${asset.id}`, { method: 'DELETE' }); // NOSONAR S9382: one asset at a time, each named in the log first
    } catch (error) {
      throw new Error(`the unfinished asset of ${asset.name} (${asset.id}) could not be deleted (${error.message}): the file is not attached again`, { cause: error });
    }
  }
}

/** What a rebuild says of a published release's files: that it holds them all and leaves them, or which it lacks (and attaches, those alone). */
function lackingLine({ tag, lacking }) {
  if (lacking.length === 0) return `the release ${tag} is published with all its files: they are left as they are, and only its notes are written`;
  const names = lacking.length === 1 ? lacking[0] : `${lacking.slice(0, -1).join(', ')} and ${lacking.at(-1)}`;
  return `the release ${tag} is published without ${names}: only ${lacking.length === 1 ? 'that file is' : 'those files are'} attached, and the files it has are left as they are`;
}

/**
 * The files of the four apps for the download table of a release that is already published: the ones it holds keep the size and the SHA-256 its own table gives them (the files of a rebuild are other bytes, and the table must describe the files
 * that people can download), and an app it lacks is listed with the new file's. Null when a held app has no row in the body or no size, so the table cannot be written truthfully.
 */
export function tableFilesOfPublished({ published, files }) {
  const held = new Map((published.assets ?? []).filter((asset) => isUploaded(asset)).map((asset) => [asset.name, asset.size])); // an unfinished asset is no file people can download: its app is listed with the new file's own size and hash
  const rows = String(published.body ?? '').split('\n');
  const result = [];
  for (const file of files) {
    if (!held.has(file.name)) {
      result.push(file);
      continue;
    }
    const row = rows.find((line) => line.startsWith(`| [${file.name}](`));
    const sha256 = row?.split('`')[1]; // the row's one code span is the SHA-256
    const bytes = held.get(file.name);
    if (!SHA256_FORM.test(sha256 ?? '') || !Number.isSafeInteger(bytes) || bytes <= 0) return null;
    result.push({ name: file.name, bytes, sha256 });
  }
  return result;
}

// Deletes the draft this run made, and says whether that worked (a failed delete is logged: the next run deletes the draft).
async function takeBackDraft({ send, api, tag, draft, log }) {
  try {
    await send(`${api}/releases/${draft.id}`, { method: 'DELETE' });
    log(`the draft release ${tag} was deleted: nothing is published`);
  } catch (deleteError) {
    log(`the draft release ${tag} could not be deleted (${deleteError.message}): the next run deletes it`);
  }
}

// The publish failed or its answer was lost: GitHub is asked before anything is deleted. A release that shows published is whole (every file was attached before the publish): it is kept and returned. A draft is deleted, and when GitHub
// cannot be asked nothing is deleted (the next run deletes the draft if it still is one). Either way the publish's own failure is what is thrown when the release is not kept.
async function settlePublish({ send, api, tag, draft, error, log }) {
  let now;
  try {
    now = await send(`${api}/releases/${draft.id}`);
  } catch (checkError) {
    log(`the draft release ${tag} could not be checked (${checkError.message}): the next run deletes it if it is still a draft`);
    throw error;
  }
  if (now.draft === false) {
    log(`the publish of the release ${tag} was not answered (${error.message}), but GitHub shows it published`);
    return now;
  }
  await takeBackDraft({ send, api, tag, draft, log });
  throw error;
}

// Makes the release as a draft, attaches every file, and publishes it. A failure while the files go up deletes the draft, says whether that worked, and passes the failure on; a failure of the publish itself is settled by asking GitHub
// (`settlePublish`). `wrote` is told when the draft exists: from then on a refusal is a failure, not a skip. Returns the published release.
async function releaseThroughDraft({ send, api, tag, fields, attach, wrote, log }) {
  const draft = await send(`${api}/releases`, { method: 'POST', body: JSON.stringify({ ...fields, draft: true }), type: 'application/json' });
  wrote();
  log(`created the draft release ${tag}`);
  try {
    await attach(draft);
  } catch (error) {
    await takeBackDraft({ send, api, tag, draft, log });
    throw error;
  }
  try {
    return await send(`${api}/releases/${draft.id}`, { method: 'PATCH', body: JSON.stringify({ draft: false }), type: 'application/json' });
  } catch (error) {
    return settlePublish({ send, api, tag, draft, error, log });
  }
}

// Attaches the files in order. A file is never deleted or replaced: the caller leaves out the ones the release already has. Each upload says its size and how long it took (`now` is a clock in milliseconds).
async function attachFiles({ send, repository, release, files, disk, now, log }) {
  const upload = `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets`;
  for (const file of files) {
    const started = now();
    // a release file's stream is opened here, when its turn comes, and ends with its upload; a small body (SHA256SUMS) is sent as it is
    const body = file.content ?? disk.open(file.file);
    try {
      await send(`${upload}?name=${encodeURIComponent(file.name)}`, { method: 'POST', body, length: file.bytes, type: 'application/octet-stream' }); // NOSONAR S9382: in order, one upload at a time
    } finally {
      // whether the upload went through or failed, the file's stream is let go of here (a stream that has ended is destroyed already, and destroying it again does nothing; a Buffer has no destroy)
      body.destroy?.();
    }
    log(`attached ${file.name} (${megabytes(file.bytes)} in ${((now() - started) / 1000).toFixed(1)} s)`);
  }
}

/**
 * Publishes the release of v<VERSION>. Returns the exit code (0, 1, 2 or 3) and says what happened through `log`.
 * `readFile(path)` returns the bytes of a small file (the notes, SHA256SUMS), `disk` has `size(path)`, `hash(path)` and `open(path)` (a read stream) for the release files, `git(args)` the output of a git command, `fetch` is
 * `globalThis.fetch`'s shape, `now()` the clock in milliseconds.
 */
export async function publish({ env, root = '.', fetch, git, readFile, disk = REAL_DISK, now = Date.now, log }) {
  const stopped = precheck(env, log);
  if (stopped !== null) return stopped;
  const version = env.VERSION;
  const repository = env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY;
  const tag = `v${version}`;
  const api = `https://api.github.com/repos/${repository}`;
  const send = (url, options) => call({ fetch, token: env.GITHUB_TOKEN }, url, options);
  let written = false; // the release (its draft, or the published one) was created or updated: a refusal after that is a failure, not a skip
  try {
    // Everything that can be wrong with what is here comes first, before anything is written to GitHub.
    const whatsNew = Buffer.from(await readFile(path.join(root, notesPath(version)))).toString('utf8');
    if (whatsNew.trim() === '') throw new Error(`${notesPath(version)} is empty`);
    const { files, sums } = await readFiles({ folder: path.join(root, DESKTOP_FOLDER), version, readFile, disk });

    const repo = await send(api);
    if (repo.permissions?.push === false) throw new RefusedError(`the token cannot write to ${repository}`);
    const releases = await send(`${api}/releases?per_page=30`);
    const previousTag = previousReleaseTag(releases, tag) ?? FIRST_PREVIOUS_TAG;
    const commits = commitsBetween({ git, previousTag, tag });
    if (commits === null) log(`${previousTag} is not in this checkout: the body links the comparison and lists no commits`);
    const image = imageOf({ env, version, log });
    const apps = artifactNames(version).apps;
    const appFiles = files.filter((file) => apps.includes(file.name));
    const bodyOf = (tableFiles) => {
      const body = buildBody({ repository, version, previousTag, whatsNew, files: tableFiles, commits, image });
      if (body.length > BODY_LIMIT) throw new Error(`the release body is ${body.length} characters, over GitHub's ${BODY_LIMIT}`);
      return body;
    };
    // a new release says this build's files; a published one says the files it holds (or, when its table cannot be read, no body is sent)
    const base = { tag_name: tag, name: `AIM ${version}`, draft: false, prerelease: false };
    const fresh = { ...base, body: bodyOf(appFiles) }; // made here, before GitHub is written to: a body over the limit stops the run first
    const fieldsOf = (published) => {
      if (published === null) return fresh;
      const tableFiles = tableFilesOfPublished({ published, files: appFiles });
      return tableFiles === null ? base : { ...base, body: bodyOf(tableFiles) };
    };
    const everyFile = [...files.map(({ name, bytes, file }) => ({ name, bytes, file })), { name: SUMS_FILE, bytes: sums.length, content: sums }];
    // `held` names the files the release already has: those are not touched; the ones it lacks are attached, and their names are returned
    const attach = async (release, held = new Set(), unfinished = []) => {
      const lacking = everyFile.filter((file) => !held.has(file.name));
      await removeUnfinished({ send, api, tag, unfinished, names: lacking.map((file) => file.name), log });
      await attachFiles({ send, repository, release, files: lacking, disk, now, log });
      return lacking.map((file) => file.name);
    };
    const wrote = () => {
      written = true;
    };
    const release = await writeRelease({ send, api, tag, fieldsOf, drafts: draftsOfTag(releases, tag), attach, wrote, log });
    const where = release.html_url ?? `https://github.com/${repository}/releases/tag/${tag}`;
    log(`GitHub release published: ${where}`);
    return EXIT_PUBLISHED;
  } catch (error) {
    if (error instanceof RefusedError && !written) {
      log(`GitHub release SKIPPED: GitHub refused the credential (${error.message}); the tag, the images and the archive are the release`);
      return EXIT_SKIPPED;
    }
    log(`GitHub release FAILED: ${error.message}`);
    return EXIT_FAILED;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // git runs in the workspace Jenkins checked out (scripts/git.mjs, the one place the repo's tooling runs git)
  const git = (args) => runGit(process.cwd(), args);
  process.exitCode = await publish({
    env: process.env,
    root: process.cwd(),
    fetch: globalThis.fetch,
    git,
    readFile: readFileFromDisk,
    log: (line) => console.log(line),
  });
}
