// Tests for scripts/ci-desktop.mjs, the Windows lane's side of a release (design §6.11, D112): the names expected for a version, the lane's folder and
// its record, the sums file, the version stamp and the clean-up's decision of what counts as a leftover. The files are made in throwaway folders and
// the process list and the process killer are fakes; nothing here needs Windows or Jenkins. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  artifactNames,
  BUILD_FOLDER,
  DESKTOP_FOLDER,
  deliveryProblems,
  folderProblems,
  leftoversOf,
  parseRecord,
  RECORD_FILE,
  recordText,
  runCommand,
  SUMS_FILE,
  sumsProblems,
  sumsText,
} from './ci-desktop.mjs';

const VERSION = '1.19.3';
const NAMES = artifactNames(VERSION);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
/** A file name as a regular expression that matches only itself. */
const escaped = (name) => name.replaceAll('.', String.raw`\.`);

describe('the names expected for a version', () => {
  it('are the installer and the zip of build:desktop, with the stamped version in both', () => {
    assert.equal(NAMES.installer, 'AIM-1.19.3-win-x64-setup.exe');
    assert.equal(NAMES.zip, 'AIM-1.19.3-win-x64.zip');
    assert.deepEqual(NAMES.all, [NAMES.installer, NAMES.zip]);
    assert.equal(artifactNames('1.20.0').installer, 'AIM-1.20.0-win-x64-setup.exe');
  });

  it('refuse a version that is not MAJOR.MINOR.PATCH', () => {
    for (const bad of ['', '1.19', 'v1.19.3', '1.19.3-rc1', '1.19.3\n', undefined]) {
      assert.throws(() => artifactNames(bad), /is not MAJOR\.MINOR\.PATCH/, String(bad));
    }
  });
});

describe('the lane\'s folder holds exactly the two files, and neither is empty', () => {
  const two = [
    { name: NAMES.installer, bytes: 100 },
    { name: NAMES.zip, bytes: 200 },
  ];

  it('accepts the two files in any order', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: two }), []);
    assert.deepEqual(folderProblems({ version: VERSION, files: [...two].reverse() }), []);
  });

  it('names a file that is missing', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: [two[0]] }), [`${NAMES.zip} is missing`]);
    assert.equal(folderProblems({ version: VERSION, files: [] }).length, 2);
  });

  it('names a file that is empty, or whose size is not a number', () => {
    assert.deepEqual(folderProblems({ version: VERSION, files: [{ name: NAMES.installer, bytes: 0 }, two[1]] }), [`${NAMES.installer} is empty`]);
    assert.equal(folderProblems({ version: VERSION, files: [{ name: NAMES.installer, bytes: Number.NaN }, two[1]] }).length, 1);
    assert.equal(folderProblems({ version: VERSION, files: [{ name: NAMES.installer }, two[1]] }).length, 1);
    assert.equal(folderProblems({ version: VERSION, files: [{ name: NAMES.installer, bytes: -5 }, two[1]] }).length, 1);
  });

  it('names a file that is not one of the two, and a file of another version', () => {
    const other = artifactNames('1.19.2');
    assert.deepEqual(folderProblems({ version: VERSION, files: [...two, { name: 'builder-debug.yml', bytes: 3 }] }), ['builder-debug.yml is not one of the two files of this release']);
    const old = folderProblems({ version: VERSION, files: [{ name: other.installer, bytes: 1 }, { name: other.zip, bytes: 1 }] });
    assert.equal(old.length, 4, 'both expected names missing, both found names unexpected');
  });
});

describe('the sums file', () => {
  const entries = [
    { name: NAMES.zip, sha256: HASH_B },
    { name: NAMES.installer, sha256: HASH_A },
  ];

  it('is `<sha256>  <name>` (two spaces), sorted by name, LF, ending in one LF', () => {
    const text = sumsText(entries);
    assert.equal(text, `${HASH_A}  ${NAMES.installer}\n${HASH_B}  ${NAMES.zip}\n`);
    assert.ok(!text.includes('\r'));
    assert.equal(sumsText([...entries].reverse()), text, 'the order of the input does not matter');
  });

  it('names every artifact once, and nothing else', () => {
    assert.deepEqual(sumsProblems(sumsText(entries), NAMES.all), []);
    assert.equal(sumsProblems(`${HASH_A}  ${NAMES.installer}\n`, NAMES.all).length, 1);
    assert.match(sumsProblems(`${HASH_A}  ${NAMES.installer}\n`, NAMES.all)[0], /does not name AIM-1\.19\.3-win-x64\.zip/);
    assert.match(sumsProblems(`${sumsText(entries)}${HASH_A}  extra.bin\n`, NAMES.all).join('\n'), /extra\.bin/);
  });

  it('is refused when it is CRLF, unsorted, repeats a name, has a short hash or a single space', () => {
    assert.notDeepEqual(sumsProblems(sumsText(entries).replaceAll('\n', '\r\n'), NAMES.all), []);
    assert.notDeepEqual(sumsProblems(`${HASH_B}  ${NAMES.zip}\n${HASH_A}  ${NAMES.installer}\n`, NAMES.all), []);
    assert.notDeepEqual(sumsProblems(`${sumsText(entries)}${HASH_A}  ${NAMES.installer}\n`, NAMES.all), []);
    assert.notDeepEqual(sumsProblems(`abc  ${NAMES.installer}\n${HASH_B}  ${NAMES.zip}\n`, NAMES.all), []);
    assert.notDeepEqual(sumsProblems(`${HASH_A} ${NAMES.installer}\n${HASH_B}  ${NAMES.zip}\n`, NAMES.all), []);
    assert.notDeepEqual(sumsProblems(sumsText(entries).trimEnd(), NAMES.all), [], 'no final LF');
  });

  it('will not write a hash that is not 64 lower-case hex characters', () => {
    assert.throws(() => sumsText([{ name: NAMES.zip, sha256: 'ABC' }]), /not a SHA-256/);
    assert.throws(() => sumsText([{ name: NAMES.zip, sha256: HASH_A.toUpperCase() }]), /not a SHA-256/);
  });
});

describe('the record the lane writes and the gate reads', () => {
  const files = [
    { name: NAMES.installer, bytes: 10, sha256: HASH_A },
    { name: NAMES.zip, bytes: 20, sha256: HASH_B },
  ];

  it('round-trips, with the files in name order', () => {
    const text = recordText({ version: VERSION, files: [...files].reverse() });
    assert.ok(text.endsWith('\n'));
    assert.deepEqual(parseRecord(text), { version: VERSION, files });
  });

  it('is refused when it is not JSON, has another shape or a bad hash', () => {
    assert.throws(() => parseRecord('{'), /not valid JSON/);
    assert.throws(() => parseRecord('[]'), /version/);
    assert.throws(() => parseRecord(JSON.stringify({ version: VERSION, files: 'x' })), /files/);
    assert.throws(() => parseRecord(JSON.stringify({ version: VERSION, files: [{ name: 'a', bytes: 1, sha256: 'z' }] })), /sha256/);
    assert.throws(() => parseRecord(JSON.stringify({ version: VERSION, files: [{ name: 'a', bytes: 0.5, sha256: HASH_A }] })), /bytes/);
  });

  it('agrees with the files found: version, names, sizes and hashes', () => {
    const record = { version: VERSION, files };
    assert.deepEqual(deliveryProblems({ version: VERSION, found: files, record }), []);
    assert.match(deliveryProblems({ version: '1.19.4', found: files, record }).join('\n'), /record is for 1\.19\.3, not 1\.19\.4/);
    const flipped = [files[0], { ...files[1], sha256: HASH_A }];
    assert.match(deliveryProblems({ version: VERSION, found: flipped, record }).join('\n'), new RegExp(`${escaped(NAMES.zip)}: the record says sha256 b`));
    const shorter = [files[0], { ...files[1], bytes: 19 }];
    assert.match(deliveryProblems({ version: VERSION, found: shorter, record }).join('\n'), /record says 20 bytes, the file has 19/);
    assert.match(deliveryProblems({ version: VERSION, found: [files[0]], record }).join('\n'), /zip is missing/);
  });
});

describe('the leftovers of a build on the shared desktop', () => {
  const WORKSPACE = String.raw`C:\jenkins\workspace\aim_s19-desktop`;
  const app = String.raw`C:\jenkins\workspace\aim_s19-desktop\dist\desktop\win-unpacked\AIM.exe`;
  const innerNode = String.raw`C:\jenkins\workspace\aim_s19-desktop\dist\desktop\win-unpacked\resources\node\node.exe`;
  const processes = [
    { pid: 4, ppid: 0, name: 'System', path: null },
    { pid: 100, ppid: 4, name: 'node.exe', path: String.raw`C:\Program Files\nodejs\node.exe` },
    { pid: 200, ppid: 100, name: 'AIM.exe', path: app },
    { pid: 201, ppid: 200, name: 'AIM.exe', path: app },
    { pid: 202, ppid: 200, name: 'node.exe', path: innerNode },
    { pid: 300, ppid: 4, name: 'explorer.exe', path: String.raw`C:\Windows\explorer.exe` },
    { pid: 400, ppid: 4, name: 'AIM.exe', path: String.raw`C:\jenkins\workspace\aim_s19-desktop2\dist\AIM.exe` },
  ];
  const left = (list, extra = {}) => leftoversOf(list, { workspace: WORKSPACE, ownPid: 999, ...extra });

  it('are the processes whose program is inside this workspace, by name and pid', () => {
    assert.deepEqual(left(processes).map(({ pid, name }) => [pid, name]), [[200, 'AIM.exe'], [201, 'AIM.exe'], [202, 'node.exe']]);
    assert.ok(left(processes).every((l) => l.path.startsWith(WORKSPACE) && l.why.length > 0));
  });

  it('are not the system\'s Node, the explorer, a process whose program cannot be read, or a folder that only starts with the same name', () => {
    assert.deepEqual(left(processes.filter((p) => p.pid < 200 || p.pid > 202)), []);
  });

  it('compares the way Windows does: case does not matter, a slash is a backslash, a trailing separator is optional', () => {
    const shouting = [{ pid: 7, ppid: 4, name: 'AIM.exe', path: app.toUpperCase() }];
    assert.equal(left(shouting).length, 1);
    for (const workspace of [WORKSPACE.toLowerCase(), `${WORKSPACE}\\`, WORKSPACE.replaceAll('\\', '/')]) {
      assert.equal(leftoversOf(shouting, { workspace, ownPid: 999 }).length, 1, workspace);
    }
  });

  it('never include the process running the clean-up or any ancestor of it, even when it runs from the workspace', () => {
    const mine = [
      { pid: 10, ppid: 4, name: 'cmd.exe', path: String.raw`C:\jenkins\workspace\aim_s19-desktop\tool\cmd.exe` },
      { pid: 11, ppid: 10, name: 'node.exe', path: String.raw`C:\jenkins\workspace\aim_s19-desktop\node\node.exe` },
      { pid: 12, ppid: 4, name: 'AIM.exe', path: app },
    ];
    assert.deepEqual(left(mine, { ownPid: 11 }).map((l) => l.pid), [12]);
  });

  it('survive a process list whose parents form a loop (a reused pid)', () => {
    const loop = [
      { pid: 1, ppid: 2, name: 'a.exe', path: String.raw`C:\x\a.exe` },
      { pid: 2, ppid: 1, name: 'b.exe', path: String.raw`C:\x\b.exe` },
    ];
    assert.deepEqual(left(loop, { ownPid: 1 }), []);
  });

  it('include a crash dialog (WerFault.exe) wherever it runs: a modal dialog left open is the same failure', () => {
    const dialog = [{ pid: 55, ppid: 4, name: 'WerFault.exe', path: String.raw`C:\Windows\System32\WerFault.exe` }];
    const [found] = left(dialog);
    assert.equal(found.pid, 55);
    assert.match(found.why, /crash dialog/);
    assert.equal(left([{ ...dialog[0], name: 'werfault.exe' }]).length, 1);
  });
});

/** A throwaway checkout: a folder the commands treat as the workspace. */
let root;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-ci-desktop-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = async (argv, env = {}, deps = {}) => {
  const said = [];
  const code = await runCommand(argv, { VERSION, ...env }, { root, log: (line) => said.push(line), ...deps });
  return { code, said, text: said.join('\n') };
};

/** What build:desktop leaves in dist/desktop: the two files among the packager's other output. */
async function fakeBuild({ installer = 'installer bytes', zip = 'zip bytes', version = VERSION } = {}) {
  const names = artifactNames(version);
  const dir = path.join(root, BUILD_FOLDER);
  await mkdir(path.join(dir, 'win-unpacked'), { recursive: true });
  if (installer !== null) await writeFile(path.join(dir, names.installer), installer);
  if (zip !== null) await writeFile(path.join(dir, names.zip), zip);
  await writeFile(path.join(dir, 'builder-debug.yml'), 'x');
  await writeFile(path.join(dir, `${names.installer}.blockmap`), 'x');
  await writeFile(path.join(dir, 'win-unpacked', 'AIM.exe'), 'x');
}

describe('collect: the two files go to the lane\'s folder with a record', () => {
  it('copies exactly the installer and the zip, leaves the packager\'s other output behind, and writes the record with the real hashes', async () => {
    await fakeBuild();
    const { code, text } = await run(['collect']);
    assert.equal(code, 0, text);
    assert.deepEqual((await readdir(path.join(root, DESKTOP_FOLDER))).toSorted(), [NAMES.installer, NAMES.zip]);
    const record = parseRecord(await readFile(path.join(root, RECORD_FILE), 'utf8'));
    assert.deepEqual(record, {
      version: VERSION,
      files: [
        { name: NAMES.installer, bytes: 15, sha256: sha('installer bytes') },
        { name: NAMES.zip, bytes: 9, sha256: sha('zip bytes') },
      ],
    });
    assert.match(text, new RegExp(escaped(NAMES.installer)));
  });

  it('replaces what an earlier run left in the lane\'s folder', async () => {
    await fakeBuild();
    await mkdir(path.join(root, DESKTOP_FOLDER), { recursive: true });
    await writeFile(path.join(root, DESKTOP_FOLDER, 'stale.bin'), 'old');
    assert.equal((await run(['collect'])).code, 0);
    assert.deepEqual((await readdir(path.join(root, DESKTOP_FOLDER))).toSorted(), [NAMES.installer, NAMES.zip]);
  });

  it('fails naming the file build:desktop did not make, and what the folder holds instead', async () => {
    await fakeBuild({ zip: null });
    const { code, text } = await run(['collect']);
    assert.equal(code, 1);
    assert.match(text, new RegExp(`${escaped(NAMES.zip)} was not made by build:desktop`));
    assert.match(text, /dist[\\/]desktop holds: .*builder-debug\.yml/);
  });

  it('fails on an empty file and on a build of another version', async () => {
    await fakeBuild({ installer: '' });
    const empty = await run(['collect']);
    assert.equal(empty.code, 1);
    assert.match(empty.text, /AIM-1\.19\.3-win-x64-setup\.exe is empty/);
    await rm(path.join(root, BUILD_FOLDER), { recursive: true });
    await fakeBuild({ version: '1.19.2' });
    assert.equal((await run(['collect'])).code, 1, 'the artifacts must carry the version the Version stage decided');
  });
});

describe('verify: the controller checks what came back from the agent before the tag', () => {
  /** What the stash gives the controller: the lane's folder and its record. */
  async function delivered() {
    await fakeBuild();
    assert.equal((await run(['collect'])).code, 0);
  }

  it('passes for what collect made, and prints each file with its size and hash', async () => {
    await delivered();
    const { code, text } = await run(['verify']);
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(sha('zip bytes')));
  });

  it('fails when a byte changed on the way, naming the file and both hashes', async () => {
    await delivered();
    await writeFile(path.join(root, DESKTOP_FOLDER, NAMES.zip), 'zip bytez');
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, /the record says sha256 /);
  });

  it('fails when a file is missing, when there is no record, and when the record is for another version', async () => {
    await delivered();
    assert.equal((await run(['verify'], { VERSION: '1.19.4' })).code, 1);
    await rm(path.join(root, DESKTOP_FOLDER, NAMES.installer));
    assert.equal((await run(['verify'])).code, 1);
    await rm(path.join(root, RECORD_FILE));
    const none = await run(['verify']);
    assert.equal(none.code, 1);
    assert.match(none.text, new RegExp(escaped(RECORD_FILE)));
  });

  it('fails on a third file in the lane\'s folder', async () => {
    await delivered();
    await writeFile(path.join(root, DESKTOP_FOLDER, 'notes.txt'), 'x');
    const { code, text } = await run(['verify']);
    assert.equal(code, 1);
    assert.match(text, /notes\.txt is not one of the two files/);
  });
});

describe('sums: the SHA256SUMS file the release archives beside the two files', () => {
  it('names every artifact with the hash of the bytes in the folder now, and checks what it wrote', async () => {
    await fakeBuild();
    await run(['collect']);
    const { code, text } = await run(['sums']);
    assert.equal(code, 0, text);
    const written = await readFile(path.join(root, DESKTOP_FOLDER, SUMS_FILE), 'utf8');
    assert.equal(written, `${sha('installer bytes')}  ${NAMES.installer}\n${sha('zip bytes')}  ${NAMES.zip}\n`);
    assert.deepEqual(sumsProblems(written, NAMES.all), []);
  });

  it('is written again, not extended, when the file is already there, and does not list itself', async () => {
    await fakeBuild();
    await run(['collect']);
    await run(['sums']);
    assert.equal((await run(['sums'])).code, 0);
    const written = await readFile(path.join(root, DESKTOP_FOLDER, SUMS_FILE), 'utf8');
    assert.equal(written.split('\n').length, 3);
    assert.ok(!written.includes(SUMS_FILE));
  });

  it('fails, and writes nothing, when a file is missing or empty', async () => {
    await fakeBuild();
    await run(['collect']);
    await writeFile(path.join(root, DESKTOP_FOLDER, NAMES.zip), '');
    const { code, text } = await run(['sums']);
    assert.equal(code, 1);
    assert.match(text, /zip is empty/);
    assert.ok(!(await readdir(path.join(root, DESKTOP_FOLDER))).includes(SUMS_FILE));
  });
});

describe('stamp: the release\'s version goes into every manifest of the checkout', () => {
  const manifest = (version) => `{\n  "name": "x",\n  "version": "${version}",\n  "private": true\n}\n`;

  async function checkout() {
    for (const dir of ['.', 'packages/core', 'apps/web', 'apps/worker', 'apps/desktop']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), manifest('1.19.0'));
    }
    await mkdir(path.join(root, 'apps', 'notes'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'notes', 'readme.txt'), 'not a package');
  }

  it('changes the version line of the root and of each package of packages/* and apps/*, and nothing else', async () => {
    await checkout();
    const { code, text } = await run(['stamp']);
    assert.equal(code, 0, text);
    for (const dir of ['.', 'packages/core', 'apps/web', 'apps/worker', 'apps/desktop']) {
      assert.equal(await readFile(path.join(root, dir, 'package.json'), 'utf8'), manifest(VERSION), dir);
    }
    assert.match(text, /5 manifest/);
  });

  it('fails on a version that is not MAJOR.MINOR.PATCH, and on a checkout with no root manifest', async () => {
    await checkout();
    assert.equal((await run(['stamp'], { VERSION: '1.19' })).code, 2);
    await rm(path.join(root, 'package.json'));
    assert.equal((await run(['stamp'])).code, 1);
  });
});

describe('clean: the lane leaves the desktop as the next build expects it', () => {
  const inside = (name) => ({ pid: 0, ppid: 4, name, path: `C:\\agent\\ws\\${name}` });

  /** A fake machine: a process list that `end` shortens. */
  function machine(list, { stubborn = [] } = {}) {
    const alive = new Map(list.map((p) => [p.pid, p]));
    const ended = [];
    return {
      ended,
      list: async () => [...alive.values()],
      end: async (pid) => {
        ended.push(pid);
        if (!stubborn.includes(pid)) alive.delete(pid);
      },
    };
  }
  const asWindows = { platform: 'win32', workspace: String.raw`C:\agent\ws`, ownPid: 999 };

  it('exits 0 and says so when nothing of this workspace is running', async () => {
    const fake = machine([{ ...inside('node.exe'), pid: 5, path: String.raw`C:\Program Files\nodejs\node.exe` }]);
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake });
    assert.equal(code, 0, text);
    assert.deepEqual(fake.ended, []);
    assert.match(text, /desktop is clean/);
  });

  it('reports each leftover by name and pid, ends it, and exits 1: it is a failure of the smoke', async () => {
    const fake = machine([{ ...inside('AIM.exe'), pid: 21 }, { ...inside('node.exe'), pid: 22 }, { pid: 23, ppid: 4, name: 'explorer.exe', path: String.raw`C:\Windows\explorer.exe` }]);
    const { code, text } = await run(['clean'], {}, { ...asWindows, ...fake });
    assert.equal(code, 1);
    assert.match(text, /AIM\.exe pid 21/);
    assert.match(text, /node\.exe pid 22/);
    assert.ok(!/explorer/.test(text));
    assert.deepEqual(fake.ended.toSorted((a, b) => a - b), [21, 22]);
    assert.match(text, /ended/);
  });

  it('says which process could not be ended, still exits 1, and a failing end does not stop the others', async () => {
    const failing = machine([{ ...inside('AIM.exe'), pid: 31 }, { ...inside('AIM.exe'), pid: 32 }], { stubborn: [31] });
    const end = async (pid) => {
      if (pid === 31) throw new Error('Access is denied');
      await failing.end(pid);
    };
    const { code, text } = await run(['clean'], {}, { ...asWindows, list: failing.list, end });
    assert.equal(code, 1);
    assert.match(text, /pid 31 could not be ended/);
    assert.match(text, /pid 32/);
  });

  it('is for the Windows agent: elsewhere it refuses instead of claiming a clean desktop', async () => {
    const { code, text } = await run(['clean'], {}, { ...asWindows, platform: 'linux', ...machine([]) });
    assert.equal(code, 2);
    assert.match(text, /Windows/);
  });
});

describe('the command line', () => {
  it('exits 2 for an unknown command and for a command that needs VERSION without one', async () => {
    const unknown = await run(['frobnicate']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.text, /usage: ci-desktop\.mjs collect\|verify\|sums\|stamp\|clean/);
    for (const command of ['collect', 'verify', 'sums', 'stamp']) {
      const missing = await run([command], { VERSION: '' });
      assert.equal(missing.code, 2, command);
      assert.match(missing.text, /needs VERSION/);
    }
  });
});
