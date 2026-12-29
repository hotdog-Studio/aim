// Tests for scripts/installer-tools.mjs: the archives of the optional tools the Windows installer unpacks one by one, and the putting back of the tools into the unpacked app and the zip.
// 7-Zip never runs here: the archiver is a fake that writes the archive file itself and answers the listing from a text, so the tests read and write only a scratch folder.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  ARCHIVES_FOLDER,
  archiveNameOf,
  lastFileOf,
  makeToolArchives,
  restoreTools,
  runSevenZip,
  shippedToolIds,
  toolArchiveOptions,
} from './installer-tools.mjs';
import { MARKER, licenceTextPaths, loadManifest, platformKey, toolsOf } from './tools-manifest.mjs';

const KEY = platformKey('win32', 'x64');
const manifest = loadManifest();
const tools = toolsOf(manifest, KEY);

const LISTING = [
  'Path = .aim-tool.json\nFolder = -\nAttributes = A',
  'Path = bin\nFolder = +\nAttributes = D',
  'Path = bin\\tool.exe\nFolder = -\nAttributes = A',
  'Path = share\nFolder = +\nAttributes = D',
].join('\n\n');

let root;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'aim-installer-tools-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A server folder holding the given tools (each with its marker, one file and, unless `texts` is false, every licence text the manifest names for it). */
function serverWith(ids, { marker = true, texts = true } = {}) {
  const serverDir = path.join(root, 'server');
  for (const id of ids) {
    const folder = path.join(serverDir, 'tools', KEY, id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, `${id}.exe`), id);
    if (marker) writeFileSync(path.join(folder, MARKER), '{}');
    if (texts) {
      for (const text of licenceTextPaths(tools[id])) {
        mkdirSync(path.dirname(path.join(folder, ...text.split('/'))), { recursive: true });
        writeFileSync(path.join(folder, ...text.split('/')), `the text ${text}`);
      }
    }
  }
  return serverDir;
}

/** A fake packager archiver: `archive` writes the file and notes the call, `exec` notes each 7-Zip run and answers the listing. */
function fakeArchiver({ listing = LISTING, failArchive = false, failRun = false } = {}) {
  const calls = { archive: [], exec: [] };
  return {
    calls,
    archive: async (format, file, dir, options) => {
      calls.archive.push({ format, file, dir, options });
      if (failArchive) throw new Error('disk full');
      writeFileSync(file, 'archive');
    },
    compressArgs: (format, options) => ['a', `-t${format}`, `-mx=${options.compression}`],
    sevenZip: async () => path.join(root, '7za.exe'),
    exec: async (program, args, options) => {
      calls.exec.push({ program, args, options });
      if (failRun) throw Object.assign(new Error('Command failed'), { stdout: 'ERROR: no space', stderr: '' });
      return { stdout: args[0] === 'l' ? listing : '' };
    },
  };
}

describe('the names', () => {
  it('names the archive of a tool <id>.7z, in a folder outside dist/desktop (which the build empties before the packager runs)', () => {
    assert.equal(archiveNameOf('ffmpeg'), 'ffmpeg.7z');
    assert.equal(ARCHIVES_FOLDER, 'desktop-tools');
  });

  it('lists the tools the platform ships, in the manifest\'s order, and leaves out one that does not ship', () => {
    assert.deepEqual(shippedToolIds(manifest, KEY), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin']);
    const clone = globalThis.structuredClone(manifest);
    clone.platforms[KEY].tools.rclone.ships = false;
    assert.deepEqual(shippedToolIds(clone, KEY), ['ffmpeg', 'restic', 'dnglab', 'hugin']);
  });

  it('makes the archives as the packager makes its own of the app: the folder\'s contents with no folder name, a plain 7z the installer\'s plugin can read', () => {
    assert.deepEqual({ ...toolArchiveOptions }, { withoutDir: true, compression: 'normal', installTimeDecodable: true });
    assert.ok(Object.isFrozen(toolArchiveOptions));
  });
});

describe('lastFileOf', () => {
  it('answers the last file of the listing, not a folder, with the path as 7-Zip writes it', () => {
    assert.equal(lastFileOf(LISTING), 'bin\\tool.exe');
  });

  it('keeps the archive\'s order (the marker is listed first, so it is not the last)', () => {
    assert.equal(lastFileOf('Path = a\nAttributes = A\n\nPath = z\nAttributes = A\n\nPath = m\nAttributes = A\n'), 'm');
  });

  it('reads a listing with Windows line ends', () => {
    assert.equal(lastFileOf('Path = a\r\nAttributes = A\r\n\r\nPath = b\r\nAttributes = A\r\n'), 'b');
  });

  it('keeps a name that holds " = "', () => {
    assert.equal(lastFileOf('Path = a = b.txt\nAttributes = A'), 'a = b.txt');
  });

  it('prefers the last file that has content: a listing that ends in a zero-byte file answers the one before it, and one with only empty files answers the last of them', () => {
    const entry = (name, size) => `Path = ${name}\nFolder = -\nSize = ${size}\nAttributes = A`;
    assert.equal(lastFileOf([entry('a.txt', 5), entry('bin\\tool.exe', 100), entry('empty.flag', 0)].join('\n\n')), 'bin\\tool.exe');
    assert.equal(lastFileOf([entry('a.txt', 0), entry('b.txt', 0)].join('\n\n')), 'b.txt');
    assert.equal(lastFileOf('Path = a\nAttributes = A\n\nPath = b\nSize = 0\nAttributes = A'), 'a', 'a file with no size line counts as having content');
  });

  it('refuses a listing with no file: an archive of folders only, or no text', () => {
    assert.throws(() => lastFileOf('Path = bin\nAttributes = D'), /holds no file/);
    assert.throws(() => lastFileOf(''), /holds no file/);
  });
});

describe('runSevenZip', () => {
  it('runs the packager\'s 7-Zip in the folder with the arguments and answers what it printed', async () => {
    const archiver = fakeArchiver();
    assert.equal(await runSevenZip(archiver, ['l', 'x.7z'], root), LISTING);
    assert.deepEqual(archiver.calls.exec.map((call) => [call.program, call.args, call.options.cwd]), [[path.join(root, '7za.exe'), ['l', 'x.7z'], root]]);
  });

  it('says what 7-Zip said when it fails, and where', async () => {
    await assert.rejects(runSevenZip(fakeArchiver({ failRun: true }), ['a', 'x.zip'], root), (error) => {
      assert.match(error.message, /^7-Zip \(a\) failed in .*: ERROR: no space$/);
      assert.equal(error.cause.message, 'Command failed');
      return true;
    });
  });
});

describe('makeToolArchives', () => {
  it('makes one archive for each tool in the folder given, from the tool\'s folder, and answers the file and the last file of each', async () => {
    const serverDir = serverWith(['ffmpeg', 'hugin']);
    const archiver = fakeArchiver();
    const outDir = path.join(root, 'out');
    const said = [];
    const made = await makeToolArchives({ serverDir, key: KEY, tools, ids: ['ffmpeg', 'hugin'], outDir, archiver, say: (line) => said.push(line) });
    assert.deepEqual(made, {
      ffmpeg: { file: path.join(outDir, 'ffmpeg.7z'), last: 'bin\\tool.exe' },
      hugin: { file: path.join(outDir, 'hugin.7z'), last: 'bin\\tool.exe' },
    });
    assert.deepEqual(archiver.calls.archive.map((call) => [call.format, call.file, call.dir, call.options]), [
      ['7z', path.join(outDir, 'ffmpeg.7z'), path.join(serverDir, 'tools', KEY, 'ffmpeg'), { ...toolArchiveOptions }],
      ['7z', path.join(outDir, 'hugin.7z'), path.join(serverDir, 'tools', KEY, 'hugin'), { ...toolArchiveOptions }],
    ]);
    assert.deepEqual(archiver.calls.exec.map((call) => [call.args, call.options.cwd]), [
      [['l', '-slt', '-ba', '-sccUTF-8', path.join(outDir, 'ffmpeg.7z')], path.join(serverDir, 'tools', KEY, 'ffmpeg')],
      [['l', '-slt', '-ba', '-sccUTF-8', path.join(outDir, 'hugin.7z')], path.join(serverDir, 'tools', KEY, 'hugin')],
    ]);
    assert.equal(said.length, 2);
    assert.match(said[0], /^build-desktop: ffmpeg: ffmpeg\.7z \(\d+\.\d MB\), its last file is bin\\tool\.exe$/);
  });

  it('empties the archives\' folder first, so an archive of an earlier build never goes into the installer', async () => {
    const serverDir = serverWith(['ffmpeg']);
    const outDir = path.join(root, 'out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, 'old.7z'), 'old');
    await makeToolArchives({ serverDir, key: KEY, tools, ids: ['ffmpeg'], outDir, archiver: fakeArchiver() });
    assert.equal(existsSync(path.join(outDir, 'old.7z')), false);
    assert.equal(existsSync(path.join(outDir, 'ffmpeg.7z')), true);
  });

  it('stops when a tool has no marker (it was not fetched whole): the installer would carry no program for it', async () => {
    const serverDir = serverWith(['ffmpeg'], { marker: false });
    const archiver = fakeArchiver();
    await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools, ids: ['ffmpeg'], outDir: path.join(root, 'out'), archiver }), /no complete ffmpeg .*\.aim-tool\.json is missing.*tools:fetch/);
    assert.deepEqual(archiver.calls.archive, [], 'nothing was archived');
  });

  it('refuses a tool whose folder lacks a licence text the manifest names, with the sentence, before any archive is made', async () => {
    const serverDir = serverWith(['ffmpeg', 'rclone', 'hugin']);
    for (const [id, text] of [['ffmpeg', 'LICENSE.md'], ['rclone', 'COPYING'], ['hugin', 'doc/panotools/COPYING']]) {
      const folder = path.join(serverDir, 'tools', KEY, id);
      rmSync(path.join(folder, ...text.split('/')));
      const archiver = fakeArchiver();
      await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools, ids: ['ffmpeg', 'rclone', 'hugin'], outDir: path.join(root, 'out'), archiver }), (error) => error.message === `${id}: its licence text ${text} is not in ${folder}; run corepack pnpm tools:fetch`, id); // NOSONAR S9382: one tool after the other over the one folder
      assert.deepEqual(archiver.calls.archive, [], `${id}: nothing was archived`);
      writeFileSync(path.join(folder, ...text.split('/')), 'back');
    }
  });

  it('refuses a licence text that is a folder, not a file', async () => {
    const serverDir = serverWith(['rclone']);
    const folder = path.join(serverDir, 'tools', KEY, 'rclone');
    rmSync(path.join(folder, 'COPYING'));
    mkdirSync(path.join(folder, 'COPYING'));
    await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools, ids: ['rclone'], outDir: path.join(root, 'out'), archiver: fakeArchiver() }), /rclone: its licence text COPYING is not in .*rclone; run corepack pnpm tools:fetch/);
  });

  it('refuses every tool of the manifest that has no text in its folder, before it archives it: no tool reaches the installer without one', async () => {
    const serverDir = serverWith(['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin'], { texts: false });
    for (const id of ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin']) {
      const archiver = fakeArchiver();
      await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools, ids: [id], outDir: path.join(root, 'out'), archiver }), new RegExp(`^Error: ${id}: its licence text .* is not in `), id); // NOSONAR S9382: one tool after the other
      assert.deepEqual(archiver.calls.archive, [], id);
    }
  });

  it('stops for a tool the manifest does not list, as it would for a program with no text', async () => {
    const serverDir = serverWith(['ffmpeg']);
    await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools: {}, ids: ['ffmpeg'], outDir: path.join(root, 'out'), archiver: fakeArchiver() }), /the manifest has no tool ffmpeg for win32-x64/);
  });

  it('stops when 7-Zip fails to make an archive, or to list it', async () => {
    const serverDir = serverWith(['ffmpeg']);
    await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools, ids: ['ffmpeg'], outDir: path.join(root, 'out'), archiver: fakeArchiver({ failArchive: true }) }), /disk full/);
    await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools, ids: ['ffmpeg'], outDir: path.join(root, 'out'), archiver: fakeArchiver({ failRun: true }) }), /7-Zip \(l\) failed/);
  });

  it('stops when the archive holds no file', async () => {
    const serverDir = serverWith(['ffmpeg']);
    await assert.rejects(makeToolArchives({ serverDir, key: KEY, tools, ids: ['ffmpeg'], outDir: path.join(root, 'out'), archiver: fakeArchiver({ listing: '' }) }), /holds no file/);
  });
});

describe('restoreTools', () => {
  it('copies each tool\'s folder into the unpacked app, where the layout check and the app smoke read it, and adds the same paths to the zip', async () => {
    const serverDir = serverWith(['ffmpeg', 'rclone']);
    const unpackedDir = path.join(root, 'win-unpacked');
    mkdirSync(unpackedDir, { recursive: true });
    const archiver = fakeArchiver();
    const members = await restoreTools({ serverDir, unpackedDir, zipFile: path.join(root, 'AIM.zip'), key: KEY, ids: ['ffmpeg', 'rclone'], archiver });
    const inside = (id) => path.join('resources', 'aim', 'tools', KEY, id);
    assert.deepEqual(members, [inside('ffmpeg'), inside('rclone')]);
    assert.equal(readFileSync(path.join(unpackedDir, inside('ffmpeg'), 'ffmpeg.exe'), 'utf8'), 'ffmpeg');
    assert.equal(existsSync(path.join(unpackedDir, inside('rclone'), MARKER)), true);
    assert.deepEqual(archiver.calls.exec.map((call) => [call.args, call.options.cwd]), [
      [['a', '-tzip', '-mx=normal', path.join(root, 'AIM.zip'), inside('ffmpeg'), inside('rclone')], unpackedDir],
    ]);
  });

  it('adds nothing to a zip when it is given none (a --dir build has no zip), and still copies the tools', async () => {
    const serverDir = serverWith(['restic']);
    const unpackedDir = path.join(root, 'win-unpacked');
    mkdirSync(unpackedDir, { recursive: true });
    const archiver = fakeArchiver();
    await restoreTools({ serverDir, unpackedDir, key: KEY, ids: ['restic'], archiver });
    assert.deepEqual(archiver.calls.exec, []);
    assert.equal(existsSync(path.join(unpackedDir, 'resources', 'aim', 'tools', KEY, 'restic', 'restic.exe')), true);
  });

  it('stops when the zip cannot be added to', async () => {
    const serverDir = serverWith(['restic']);
    const unpackedDir = path.join(root, 'win-unpacked');
    mkdirSync(unpackedDir, { recursive: true });
    await assert.rejects(restoreTools({ serverDir, unpackedDir, zipFile: path.join(root, 'AIM.zip'), key: KEY, ids: ['restic'], archiver: fakeArchiver({ failRun: true }) }), /7-Zip \(a\) failed/);
  });
});

// Node's rmSync ignores its retry options on Windows (it fails with EPERM after no time at all), so the archives' folder, emptied before they are made, goes through the waiting removal (scripts/remove-waiting.mjs), which is tried.
describe('installer-tools.mjs: its removals wait for a lock', () => {
  it('imports removeWaiting and gives no rmSync retry options', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'installer-tools.mjs'), 'utf8');
    assert.match(source, /import \{ removeWaiting \} from '\.\/remove-waiting\.mjs';/);
    assert.ok(!/maxRetries|retryDelay/.test(source), 'no removal of the script is given retry options');
  });
});
