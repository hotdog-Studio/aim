// The REAL programs, on real archives: the system's tar (gzip, xz), bzip2 and dpkg-deb unpack what `corepack pnpm tools:fetch` hands them, by absolute
// path with argument arrays. The fixtures are built here with the same system tools (tar, bzip2, dpkg-deb), so the lane image and the Jenkins agents (which have them, and
// xz-utils and bzip2 since the lane image's Dockerfile gained them) run all of it; Windows has none of them and skips these cases (scripts/test-linux-fakes.mjs and
// scripts/tools-unpack.test.mjs run every rule of the same code against fakes on every machine). A case that needs `xz` and finds none says so and skips; so does a suite that needs another program of the system (tar, gzip, bzip2, dpkg-deb) and finds none, naming it (the Jenkins controller's container has no bzip2), and a skipped case never starts a program it did not find.
// What these prove that the fakes cannot: the argument list works with GNU tar and dpkg-deb, the execute bit survives, a link that stays is kept and a link that leaves is refused.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile, execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { fetchTools } from './tools-fetch.mjs';
import { pointerProblems } from './tools-licence.mjs';
import { MARKER } from './tools-manifest.mjs';
import { createSetUnpacker, resolveSystemTools, SYSTEM_DIRS, unpackBz2, unpackEnv, unpackMembers } from './tools-unpack.mjs';

const NOT_LINUX = process.platform !== 'linux' && 'Linux only: the real tar, gzip, bzip2 and dpkg-deb of the system (the same code runs against fakes on every machine)';
const TOOLS = resolveSystemTools('linux');
/**
 * The skip string of a case that needs these system programs: false when they are all there, else a sentence that names the ones that are not (the lookup is the fetch's own: the system folders, by
 * absolute path), so that a machine without one skips the case and never starts a program it did not find. The lane image has all of them; the Jenkins controller's container has no bzip2.
 */
const lacking = (...names) => {
  const gone = names.filter((name) => TOOLS[name] === undefined);
  return gone.length > 0 && `this machine has no ${gone.join(' and ')} in ${SYSTEM_DIRS.join(', ')} (the lane image has ${gone.length > 1 ? 'them' : 'it'})`;
};
const XZ = TOOLS.xz === undefined ? "xz is not installed here (the lane image has xz-utils; Debian's slim images do not)" : false;
const execFileAsync = promisify(execFile);
const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
const LIMITS = { maxEntries: 1000, maxUnpackedBytes: 10_000_000 };

/** The fetch's `run`, over the real child process: what `tools:fetch` does with `runProgram`, without its timeout and tree killer. */
async function run(file, args, { env }) {
  try {
    const done = await execFileAsync(file, args, { env, maxBuffer: 10_000_000 });
    return { status: 0, stdout: done.stdout, stderr: done.stderr };
  } catch (e) {
    return typeof e.code === 'number' ? { status: e.code, stdout: e.stdout, stderr: e.stderr } : { status: null, error: e, stdout: '', stderr: '' };
  }
}

let work;
let count = 0;
beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'aim-unpack-real-'));
  count = 0;
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** A new folder of this test. */
const folder = (name) => {
  count += 1;
  const dir = path.join(work, `${count}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const write = (dir, file, text, mode = 0o644) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text, { mode });
};
const link = (dir, file, target) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  symlinkSync(target, path.join(dir, file));
};
const names = (dir) => readdirSync(dir, { recursive: true }).map((n) => n.replaceAll('\\', '/')).toSorted();
const executable = (file) => (statSync(file).mode & 0o111) !== 0;

/** `tar -c<flag>f` of the folder `top` inside `src`, as bytes. */
function makeTar(src, flag, name = 'x.tar') {
  const file = path.join(folder('tar'), name);
  execFileSync(TOOLS.tar, [`-c${flag}f`, file, '-C', src, 'top'], { env: unpackEnv() });
  return readFileSync(file);
}

/** A .deb of `files` (`{ path: text | { data, mode } }`) and `links` (`{ path: target }`), made by dpkg-deb with xz-compressed data (which needs no xz program: dpkg-deb has the library). */
function makeDeb(name, files, links = {}) {
  const dir = folder(`deb-${name}`);
  const root = path.join(dir, 'root');
  mkdirSync(path.join(root, 'DEBIAN'), { recursive: true });
  writeFileSync(path.join(root, 'DEBIAN', 'control'), `Package: ${name}\nVersion: 1.0-1\nArchitecture: amd64\nMaintainer: test <test@example.org>\nDescription: a test package\n`);
  for (const [file, value] of Object.entries(files)) write(root, file, typeof value === 'string' ? value : value.data, typeof value === 'string' ? 0o644 : value.mode);
  for (const [file, target] of Object.entries(links)) link(root, file, target);
  const deb = path.join(dir, `${name}_1.0-1_amd64.deb`);
  // eslint-disable-next-line no-control-regex -- a control character in a name is exactly what is looked for
  if ([...Object.keys(files), ...Object.keys(links)].some((file) => /[\u0000-\u001f]/.test(file))) makeDebByHand(dir, root, deb);
  else execFileSync(TOOLS['dpkg-deb'], ['--root-owner-group', '-Zxz', '-b', root, deb], { env: unpackEnv(), stdio: 'ignore' });
  return readFileSync(deb);
}

/** One member of an ar archive: the 60-byte header (the name and its slash, the date, the owner, the group, the mode, the size, the end mark), the bytes, and a newline when their number is odd. */
function arMember(name, data) {
  const field = (text, width) => text.padEnd(width, ' ');
  const header = field(`${name}/`, 16) + field('0', 12) + field('0', 6) + field('0', 6) + field('100644', 8) + field(String(data.length), 10) + '`\n';
  return Buffer.concat([Buffer.from(header, 'latin1'), data, data.length % 2 === 1 ? Buffer.from('\n') : Buffer.alloc(0)]);
}

/**
 * The .deb of a folder whose names hold control characters, which `dpkg-deb -b` refuses to pack: an ar archive of debian-binary, a control tar and a data tar made by tar (GNU tar packs any
 * name). The ar archive is written here (its format is a header and the bytes of each member), so that the case needs no `ar` program, which a machine that has dpkg-deb may lack.
 */
function makeDebByHand(dir, root, deb) {
  const env = unpackEnv();
  const control = path.join(dir, 'control.tar.gz');
  const data = path.join(dir, 'data.tar.gz');
  execFileSync(TOOLS.tar, ['-czf', control, '-C', path.join(root, 'DEBIAN'), '.'], { env });
  execFileSync(TOOLS.tar, ['-czf', data, '--exclude=./DEBIAN', '-C', root, '.'], { env });
  writeFileSync(deb, Buffer.concat([Buffer.from('!<arch>\n'), arMember('debian-binary', Buffer.from('2.0\n')), arMember('control.tar.gz', readFileSync(control)), arMember('data.tar.gz', readFileSync(data))]));
}

describe('arMember, the ar member the hand-made package is written with (on every machine: it starts no program)', () => {
  it('writes the 60-byte header, the bytes, and a newline after an odd number of them and none after an even number', () => {
    const odd = arMember('data.tar.gz', Buffer.from('abc'));
    assert.equal(odd.subarray(0, 60).toString('latin1'), 'data.tar.gz/    0           0     0     100644  3         `\n');
    assert.equal(odd.subarray(60).toString('latin1'), 'abc\n');
    const even = arMember('debian-binary', Buffer.from('2.0\n'));
    assert.equal(even.length, 64, 'an even number of bytes is not padded');
    assert.equal(even.subarray(0, 16).toString('latin1'), 'debian-binary/  ');
  });
});

const members = (over) => ({ files: [{ from: 'top/bin/prog', to: 'bin/prog' }, { from: 'top/LICENSE', to: 'LICENSE' }], limits: LIMITS, tools: TOOLS, run, ...over });
const areas = () => ({ tmp: folder('tmp'), stage: path.join(folder('stage'), 'out') });

describe('a tar, with the real tar', { skip: NOT_LINUX || lacking('tar', 'gzip') }, () => {
  /** A source folder for an archive: a program, a licence, a header nobody asked for and a link. */
  const source = () => {
    const src = folder('src');
    write(src, 'top/bin/prog', '#!/bin/sh\necho prog\n', 0o755);
    write(src, 'top/LICENSE', 'LICENCE');
    write(src, 'top/include/x.h', 'header');
    link(src, 'top/bin/prog-link', 'prog');
    return src;
  };

  it('unpacks a tar.gz by exact member names, keeps the execute bit of a program, and writes nothing that was not named', async () => {
    const buffer = makeTar(source(), 'z', 'x.tar.gz');
    const { tmp, stage } = areas();
    const done = await unpackMembers(members({ kind: 'tar.gz', buffer, sha256: sha(buffer), file: 'top-1.tar.gz', tmp, stage }));
    assert.deepEqual(done.files.map((f) => f.to), ['bin/prog', 'LICENSE']);
    assert.deepEqual(names(stage), ['LICENSE', 'bin', 'bin/prog']);
    assert.equal(executable(path.join(stage, 'bin', 'prog')), true, 'a program is executable: the resolver asks for X_OK');
    accessSync(path.join(stage, 'bin', 'prog'), constants.X_OK);
    assert.equal(executable(path.join(stage, 'LICENSE')), false);
    assert.equal(readFileSync(path.join(stage, 'LICENSE'), 'utf8'), 'LICENCE');
  });

  it('refuses a named member that is a link, says what tar said for a member that is not there, and refuses a member over the cap', async () => {
    const buffer = makeTar(source(), 'z', 'x.tar.gz');
    const base = { kind: 'tar.gz', buffer, sha256: sha(buffer), file: 'top-1.tar.gz' };
    await assert.rejects(unpackMembers(members({ ...base, ...areas(), files: [{ from: 'top/bin/prog-link', to: 'prog' }] })), /top\/bin\/prog-link is not a regular file in the archive/);
    await assert.rejects(unpackMembers(members({ ...base, ...areas(), files: [{ from: 'top/nothing', to: 'x' }] })), /tar failed \(exit 2\) on top-1\.tar\.gz.*top\/nothing: Not found in archive/s);
    await assert.rejects(unpackMembers(members({ ...base, ...areas(), limits: { maxEntries: 10, maxUnpackedBytes: 5 } })), /more than 5 bytes: refused/);
  });

  it('refuses bytes that are not a tar of that kind, with what gzip or tar said', async () => {
    const bytes = Buffer.from('this is not an archive at all');
    await assert.rejects(unpackMembers(members({ kind: 'tar.gz', buffer: bytes, sha256: sha(bytes), file: 'bad.tar.gz', ...areas() })), /tar failed \(exit 2\) on bad\.tar\.gz/);
  });

  it('unpacks a tar.xz when xz is installed (tar starts it by the PATH the unpack gives: the system folders)', { skip: XZ }, async () => {
    const buffer = makeTar(source(), 'J', 'x.tar.xz');
    const { tmp, stage } = areas();
    const done = await unpackMembers(members({ kind: 'tar.xz', buffer, sha256: sha(buffer), file: 'top-1.tar.xz', tmp, stage }));
    assert.deepEqual(done.files.map((f) => f.to), ['bin/prog', 'LICENSE']);
    assert.equal(executable(path.join(stage, 'bin', 'prog')), true);
  });
});

describe('a .deb, with the real dpkg-deb (xz-compressed data, no xz program involved)', { skip: NOT_LINUX || lacking('dpkg-deb') }, () => {
  it('takes usr/bin/dnglab out, executable, and runs no maintainer script', async () => {
    const buffer = makeDeb('dnglab', { 'usr/bin/dnglab': { data: '#!/bin/sh\necho dnglab 0.8.0\n', mode: 0o755 }, 'usr/share/doc/dnglab/copyright': 'c' });
    const { tmp, stage } = areas();
    const done = await unpackMembers({ kind: 'deb', buffer, sha256: sha(buffer), file: 'dnglab_1.0-1_amd64.deb', files: [{ from: 'usr/bin/dnglab', to: 'dnglab' }], limits: LIMITS, tmp, stage, tools: TOOLS, run });
    assert.deepEqual(done.files.map((f) => f.to), ['dnglab']);
    assert.equal(executable(path.join(stage, 'dnglab')), true);
    accessSync(path.join(stage, 'dnglab'), constants.X_OK);
    assert.equal(execFileSync(path.join(stage, 'dnglab'), { encoding: 'utf8' }), 'dnglab 0.8.0\n', 'it runs');
  });

  it('says what dpkg-deb said when the bytes are no package', async () => {
    const bytes = Buffer.from('not a debian package');
    await assert.rejects(unpackMembers({ kind: 'deb', buffer: bytes, sha256: sha(bytes), file: 'bad.deb', files: [{ from: 'a', to: 'a' }], limits: LIMITS, ...areas(), tools: TOOLS, run }), /dpkg-deb failed \(exit 2\) on bad\.deb/);
  });
});

describe('a bz2, with the real bzip2', { skip: NOT_LINUX || lacking('bzip2') }, () => {
  it('unpacks one compressed program and makes it executable', async () => {
    const src = folder('bz');
    write(src, 'restic_1_linux_amd64', '#!/bin/sh\necho restic 0.19.1\n');
    execFileSync(TOOLS.bzip2, ['--', path.join(src, 'restic_1_linux_amd64')], { env: unpackEnv() });
    const buffer = readFileSync(path.join(src, 'restic_1_linux_amd64.bz2'));
    const { tmp, stage } = areas();
    const done = await unpackBz2({ buffer, sha256: sha(buffer), file: 'restic_1_linux_amd64.bz2', output: 'restic', limits: { maxEntries: 1, maxUnpackedBytes: 1000 }, tmp, stage, tools: TOOLS, run });
    assert.equal(done.files[0].to, 'restic');
    assert.equal(executable(path.join(stage, 'restic')), true);
    assert.equal(execFileSync(path.join(stage, 'restic'), { encoding: 'utf8' }), 'restic 0.19.1\n');
    const bad = Buffer.from('plain text, no bzip2');
    await assert.rejects(unpackBz2({ buffer: bad, sha256: sha(bad), file: 'bad.bz2', output: 'x', limits: { maxEntries: 1, maxUnpackedBytes: 1000 }, ...areas(), tools: TOOLS, run }), /bzip2 failed \(exit 2\) on bad\.bz2/);
  });
});

describe('a set of Debian packages, with the real dpkg-deb: the links rule', { skip: NOT_LINUX || lacking('dpkg-deb', 'tar', 'gzip') }, () => {
  const tool = { limits: { maxEntries: 1000, maxUnpackedBytes: 10_000_000 }, drop: ['usr/share/doc', 'usr/share/man', 'usr/share/locale'], keepCopyright: true };
  const lib = 'usr/lib/x86_64-linux-gnu';
  const partOf = (name, buffer) => ({ part: { name, version: '1.0-1', file: `${name}_1.0-1_amd64.deb`, sha256: sha(buffer), size: buffer.length }, buffer });
  const merge = async (debs, over = {}) => {
    const areasOf = areas();
    const set = createSetUnpacker({ tool, ...areasOf, tools: TOOLS, run, ...over });
    for (const [name, buffer] of debs) await set.add(partOf(name, buffer).part, buffer); // NOSONAR S9382: one package after the other
    return { done: await set.finish(), stage: areasOf.stage };
  };

  it('keeps Debian\'s links between library names (their targets resolve inside the folder), the modes, and each package\'s copyright file', async () => {
    const tools = makeDeb('tools', { 'usr/bin/tool': { data: '#!/bin/sh\n', mode: 0o755 }, [`${lib}/libz.so.1.2.3`]: 'LIBZ', 'usr/share/doc/tools/copyright': 'C1', 'usr/share/man/man1/tool.1': 'MAN' }, { [`${lib}/libz.so.1`]: 'libz.so.1.2.3', 'usr/lib/hugin-link': `x86_64-linux-gnu/libz.so.1` });
    const libs = makeDeb('libb', { [`${lib}/libb.so.0.0.1`]: 'LIBB', 'usr/share/doc/libb/copyright': 'C2' }, { [`${lib}/libb.so.0`]: 'libb.so.0.0.1', [`${lib}/libz-too.so.1`]: '../x86_64-linux-gnu/libz.so.1' });
    const { done, stage } = await merge([['tools', tools], ['libb', libs]]);
    assert.equal(lstatSync(path.join(stage, lib, 'libz.so.1')).isSymbolicLink(), true);
    assert.equal(readlinkSync(path.join(stage, lib, 'libz.so.1')), 'libz.so.1.2.3');
    assert.equal(readFileSync(path.join(stage, lib, 'libz.so.1'), 'utf8'), 'LIBZ', 'and it leads to the library');
    assert.equal(readFileSync(path.join(stage, lib, 'libz-too.so.1'), 'utf8'), 'LIBZ', 'a link into another package\'s file, through a ..');
    assert.equal(executable(path.join(stage, 'usr', 'bin', 'tool')), true);
    assert.equal(executable(path.join(stage, lib, 'libz.so.1.2.3')), false);
    assert.equal(existsSync(path.join(stage, 'usr', 'share', 'man')), false);
    assert.equal(readFileSync(path.join(stage, 'usr', 'share', 'doc', 'libb', 'copyright'), 'utf8'), 'C2');
    assert.equal(done.kept, 9, 'the files and the links that stay: 3 and 2 links of the first package, 2 and 2 links of the second');
  });

  it('keeps of a part with keep only the files and links under its folders, and its own copyright file (a link outside them goes too, and the folders above a kept file are made)', async () => {
    const base = makeDeb('base-files', { 'usr/share/common-licenses/GPL-3': 'THE GPL-3', 'usr/share/common-licenses/Apache-2.0': 'THE APACHE', 'etc/issue': 'Ubuntu', 'usr/share/base-files/motd': 'motd', 'usr/share/doc/base-files/copyright': 'BC' }, { 'usr/share/common-licenses/GPL': 'GPL-3', 'usr/share/base-files/to-issue': '../../../etc/issue' });
    const areasOf = areas();
    const keep = createSetUnpacker({ tool, ...areasOf, tools: TOOLS, run });
    await keep.add({ ...partOf('base-files', base).part, keep: ['usr/share/common-licenses'] }, base);
    await keep.finish();
    assert.deepEqual(names(areasOf.stage), ['usr', 'usr/share', 'usr/share/common-licenses', 'usr/share/common-licenses/Apache-2.0', 'usr/share/common-licenses/GPL', 'usr/share/common-licenses/GPL-3', 'usr/share/doc', 'usr/share/doc/base-files', 'usr/share/doc/base-files/copyright']);
    assert.equal(readFileSync(path.join(areasOf.stage, 'usr', 'share', 'common-licenses', 'GPL'), 'utf8'), 'THE GPL-3', 'a link between two texts of the folder stays and leads to the text');
  });

  it('checks the pointers of a kept copyright file against the real merge: a name that is a link to a text is carried, a link that leads to nothing or to a folder is not', async () => {
    const base = makeDeb('base-files', { 'usr/share/common-licenses/GPL-3': 'THE GPL-3', 'usr/share/common-licenses/LGPL-3': 'THE LGPL', 'usr/share/doc/base-files/copyright': 'BC' }, { 'usr/share/common-licenses/GPL': 'GPL-3', 'usr/share/common-licenses/LGPL': 'LGPL-3', 'usr/share/common-licenses/NOTHING': 'not-there', 'usr/share/common-licenses/FOLDER': '.' });
    const user = makeDeb('user', { 'usr/share/doc/user/copyright': 'See /usr/share/common-licenses/GPL, /usr/share/common-licenses/LGPL-3, /usr/share/common-licenses/NOTHING and /usr/share/common-licenses/FOLDER.' });
    const areasOf = areas();
    const set = createSetUnpacker({ tool, ...areasOf, tools: TOOLS, run });
    await set.add({ ...partOf('base-files', base).part, keep: ['usr/share/common-licenses'] }, base);
    await set.add(partOf('user', user).part, user);
    await set.finish();
    assert.deepEqual(await pointerProblems({ set: 'hugin', stage: areasOf.stage, packages: ['user'] }), [
      "hugin: user's copyright file points to /usr/share/common-licenses/NOTHING, which the set does not carry",
      "hugin: user's copyright file points to /usr/share/common-licenses/FOLDER, which the set does not carry",
    ]);
  });

  it('refuses a link whose target leaves the folder: up, absolute, or through another link that goes up', async () => {
    const up = makeDeb('up', { 'usr/bin/x': 'x' }, { 'usr/lib/evil': '../../../etc/passwd' });
    await assert.rejects(merge([['up', up]]), /usr\/lib\/evil of up is a link that points at \.\.\/\.\.\/\.\.\/etc\/passwd, which leaves the folder/);
    const absolute = makeDeb('absolute', { 'usr/bin/x': 'x' }, { 'usr/lib/abs': '/etc/passwd' });
    await assert.rejects(merge([['absolute', absolute]]), /usr\/lib\/abs of absolute is a link that points at \/etc\/passwd, which is outside the folder/);
    const sneaky = makeDeb('sneaky', { 'usr/bin/x': 'x' }, { 'usr/b': '..', 'usr/c': 'b/../../outside' });
    await assert.rejects(merge([['sneaky', sneaky]]), /usr\/c is a link that really leads outside the folder/);
  });

  it('does not run a link\'s target, and a link to nothing is left (it leads nowhere)', async () => {
    const dangling = makeDeb('dangling', { 'usr/bin/x': 'x' }, { 'usr/lib/nothing': 'not-there' });
    const { stage } = await merge([['dangling', dangling]]);
    assert.equal(lstatSync(path.join(stage, 'usr', 'lib', 'nothing')).isSymbolicLink(), true);
  });

  it('refuses a file that two packages carry, and carries no setuid bit through', async () => {
    const one = makeDeb('one', { 'usr/bin/same': 'ONE', 'usr/bin/suid': { data: 'SUID', mode: 0o4755 } });
    const two = makeDeb('two', { 'usr/bin/same': 'TWO' });
    await assert.rejects(merge([['one', one], ['two', two]]), /usr\/bin\/same is in both one and two/);
    const { stage } = await merge([['one', one]]);
    assert.equal(statSync(path.join(stage, 'usr', 'bin', 'suid')).mode & 0o7000, 0);
  });

  /** Where the two links lead from the stage (two folders above it): a write through them lands in `outside` there, in the test's own temporary folder. */
  const landing = () => path.join(work, 'outside');

  it('never writes through a link: two links that each stay inside by their own text cannot send a later package\'s file out of the folder (nothing is written outside)', async () => {
    const links = makeDeb('links', { 'usr/bin/x': 'x' }, { 'a/b/up': '../..', 'a/b/esc': 'up/../..' });
    const file = makeDeb('file', { 'a/b/esc/outside/PWNED-SET': 'outside the folder' });
    await assert.rejects(merge([['links', links], ['file', file]]), /a\/b\/esc\/outside\/PWNED-SET of file would be written through the link a\/b\/esc: refused/);
    assert.equal(existsSync(landing()), false, 'nothing was written outside the stage');
  });

  it('never writes through a link that was dangling when it was placed and is satisfied by a later link of the same package', async () => {
    const dangling = makeDeb('dangling', { 'usr/bin/x': 'x' }, { 'a/b/esc': 'up/../..' });
    const both = makeDeb('both', { 'a/b/esc/outside/PWNED-DANGLING': 'outside the folder' }, { 'a/b/up': '../..' });
    await assert.rejects(merge([['dangling', dangling], ['both', both]]), /through the link a\/b\/esc: refused/);
    assert.equal(existsSync(landing()), false, 'nothing was written outside the stage');
  });

  describe('a name from an archive is printed as one line (a member called "x", a newline and an escape sequence cannot forge a console line)', () => {
    // eslint-disable-next-line no-control-regex -- a control character in a message is exactly what is looked for
    const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
    const FORGED = '\n  hugin: fetched, all in place\u001b[2K';
    const oneLine = (error) => {
      assert.doesNotMatch(error.message, CONTROL, JSON.stringify(error.message));
      assert.match(error.message, /\\x0a {2}hugin: fetched, all in place\\x1b\[2K/, 'the forged text is shown as text');
      return true;
    };

    it('in the refusal of a link that leaves the folder: the link\'s name and its target', async () => {
      const evil = makeDeb('evil', { 'usr/bin/x': 'x' }, { [`usr/lib/evil${FORGED}`]: `../../../etc/passwd${FORGED}` });
      await assert.rejects(merge([['evil', evil]]), oneLine);
    });

    it('in the refusal of a file written through a link, and of a file two packages carry', async () => {
      const links = makeDeb('links', { 'usr/bin/x': 'x' }, { [`a/b${FORGED}`]: '.' });
      const through = makeDeb('through', { [`a/b${FORGED}/file`]: 'x' });
      await assert.rejects(merge([['links', links], ['through', through]]), oneLine);
      const one = makeDeb('one', { [`usr/bin/same${FORGED}`]: 'ONE' });
      const two = makeDeb('two', { [`usr/bin/same${FORGED}`]: 'TWO' });
      await assert.rejects(merge([['one', one], ['two', two]]), oneLine);
    });
  });

  it('does not let a link hide that two packages carry one file: a package\'s file under a link to a folder of another is refused, not written over it', async () => {
    const first = makeDeb('first', { 'opt/libx.so': 'FIRST' }, { 'usr/lib/foo': '../../opt' });
    const second = makeDeb('second', { 'usr/lib/foo/libx.so': 'SECOND' });
    const areasOf = areas();
    const set = createSetUnpacker({ tool, ...areasOf, tools: TOOLS, run });
    await set.add(partOf('first', first).part, first);
    await assert.rejects(set.add(partOf('second', second).part, second), /usr\/lib\/foo\/libx\.so of second would be written through the link usr\/lib\/foo: refused/);
    assert.equal(readFileSync(path.join(areasOf.stage, 'opt', 'libx.so'), 'utf8'), 'FIRST');
  });
});

describe('the whole fetch with the real programs, from a folder, with no network', { skip: NOT_LINUX || lacking('dpkg-deb', 'tar', 'gzip') }, () => {
  it('fetches a tar.gz, a bz2, a .deb and a set into folders whose programs the resolver can run (X_OK), then finds them in place', async () => {
    const root = folder('root');
    const from = folder('from');
    const src = folder('src');
    write(src, 'top/bin/prog', '#!/bin/sh\necho prog\n', 0o755);
    write(src, 'top/LICENSE', 'LICENCE');
    const targz = makeTar(src, 'z', 'p.tar.gz');
    const setDeb = makeDeb('hugin-tools', { 'usr/bin/pto_gen': { data: '#!/bin/sh\necho pto_gen\n', mode: 0o755 }, 'usr/bin/nona': { data: '#!/bin/sh\n', mode: 0o755 }, [`${'usr/lib/x86_64-linux-gnu'}/libh.so.1.0`]: 'LIBH', 'usr/share/doc/hugin-tools/copyright': 'C' }, { 'usr/lib/x86_64-linux-gnu/libh.so.1': 'libh.so.1.0' });
    writeFileSync(path.join(from, 'p-1.tar.gz'), targz);
    writeFileSync(path.join(from, 'hugin-tools_1.0-1_amd64.deb'), setDeb);
    const baseDeb = makeDeb('base-files', { 'usr/share/common-licenses/GPL-3': 'THE GPL-3', 'usr/share/doc/base-files/copyright': 'BC' });
    writeFileSync(path.join(from, 'base-files_1.0_amd64.deb'), baseDeb);
    const own = (provides, fields) => ({ provides, version: '1.0', ships: true, licence: 'MIT', sourceUrl: 'https://example.org/s', builtBy: { name: 'p', thirdParty: false, url: 'https://example.org/b' }, builtByNote: 'x', readOn: '2026-11-18', sources: ['https://example.org/s'], limits: LIMITS, maxBytes: 1_000_000, ...fields });
    const manifest = {
      schema: 1,
      allowedHosts: ['example.org', 'snapshot.debian.org'],
      redirectHosts: ['example.org', 'snapshot.debian.org'],
      platforms: {
        'linux-x64': {
          tools: {
            prog: own(['prog'], { kind: 'tar.gz', url: 'https://example.org/p-1.tar.gz', file: 'p-1.tar.gz', sha256: sha(targz), size: targz.length, files: [{ from: 'top/bin/prog', to: 'bin/prog' }, { from: 'top/LICENSE', to: 'LICENSE' }], licenceFiles: [{ kept: 'LICENSE' }] }),
            hugin: own(['pto_gen'], {
              kind: 'deb-set',
              alsoChecks: ['nona'],
              parts: [
                { name: 'hugin-tools', version: '1.0-1', file: 'hugin-tools_1.0-1_amd64.deb', url: 'https://snapshot.debian.org/archive/debian/20230101T000000Z/pool/main/h/hugin-tools/hugin-tools_1.0-1_amd64.deb', sha256: sha(setDeb), size: setDeb.length },
                { name: 'base-files', version: '1.0', file: 'base-files_1.0_amd64.deb', url: 'https://snapshot.debian.org/archive/debian/20230101T000000Z/pool/main/b/base-files/base-files_1.0_amd64.deb', sha256: sha(baseDeb), size: baseDeb.length, keep: ['usr/share/common-licenses'] },
              ],
              run: { libraryPath: ['usr/lib/x86_64-linux-gnu'], path: ['usr/bin'] },
              drop: ['usr/share/doc', 'usr/share/man', 'usr/share/locale'],
              keepCopyright: true,
            }),
          },
        },
      },
    };
    const lines = [];
    const deps = { manifest, download: () => Promise.reject(new Error('the network was used')), run, systemTools: TOOLS, now: () => Date.now(), sleep: () => Promise.resolve(), identityOf: (pid) => Promise.resolve(pid === process.pid ? 'self' : undefined), env: {}, log: (line) => lines.push(line), progress: (line) => lines.push(line) };
    const options = { root, platform: 'linux', arch: 'x64', from };
    const done = await fetchTools(options, deps);
    assert.equal(done.exitCode, 0, lines.join('\n'));
    const platformDir = path.join(root, 'vendor', 'tools', 'linux-x64');
    for (const program of ['prog/bin/prog', 'hugin/usr/bin/pto_gen', 'hugin/usr/bin/nona']) accessSync(path.join(platformDir, program), constants.X_OK);
    assert.equal(execFileSync(path.join(platformDir, 'hugin', 'usr', 'bin', 'pto_gen'), { encoding: 'utf8' }), 'pto_gen\n');
    assert.equal(lstatSync(path.join(platformDir, 'hugin', 'usr', 'lib', 'x86_64-linux-gnu', 'libh.so.1')).isSymbolicLink(), true);
    const marker = JSON.parse(readFileSync(path.join(platformDir, 'hugin', MARKER), 'utf8'));
    assert.equal(marker.parts[0].copyright, true);
    assert.deepEqual(marker.run, { libraryPath: ['usr/lib/x86_64-linux-gnu'], path: ['usr/bin'] });
    const again = await fetchTools(options, deps);
    assert.deepEqual(again.results.map((r) => r.status), ['skipped', 'skipped']);
  });

  /** A fetch of one tar.gz tool and one set from a folder, with the real programs: `progMode` is the mode the tar member was packed with, `links` the links of the set. */
  async function smallFetch({ progMode = 0o755, links = {} } = {}) {
    const root = folder('root');
    const from = folder('from');
    const src = folder('src');
    write(src, 'top/bin/prog', '#!/bin/sh\necho prog\n', progMode);
    write(src, 'top/LICENSE', 'LICENCE');
    const targz = makeTar(src, 'z', 'p.tar.gz');
    const setDeb = makeDeb('hugin-tools', { 'usr/bin/pto_gen': { data: '#!/bin/sh\n', mode: 0o755 }, 'usr/share/doc/hugin-tools/copyright': 'C' }, links);
    writeFileSync(path.join(from, 'p-1.tar.gz'), targz);
    writeFileSync(path.join(from, 'hugin-tools_1.0-1_amd64.deb'), setDeb);
    const baseDeb = makeDeb('base-files', { 'usr/share/common-licenses/GPL-3': 'THE GPL-3', 'usr/share/doc/base-files/copyright': 'BC' });
    writeFileSync(path.join(from, 'base-files_1.0_amd64.deb'), baseDeb);
    const own = (provides, fields) => ({ provides, version: '1.0', ships: true, licence: 'MIT', sourceUrl: 'https://example.org/s', builtBy: { name: 'p', thirdParty: false, url: 'https://example.org/b' }, builtByNote: 'x', readOn: '2026-11-18', sources: ['https://example.org/s'], limits: LIMITS, maxBytes: 1_000_000, ...fields });
    const manifest = {
      schema: 1,
      allowedHosts: ['example.org', 'snapshot.debian.org'],
      redirectHosts: ['example.org', 'snapshot.debian.org'],
      platforms: {
        'linux-x64': {
          tools: {
            prog: own(['prog'], { kind: 'tar.gz', url: 'https://example.org/p-1.tar.gz', file: 'p-1.tar.gz', sha256: sha(targz), size: targz.length, files: [{ from: 'top/bin/prog', to: 'bin/prog' }, { from: 'top/LICENSE', to: 'LICENSE' }], licenceFiles: [{ kept: 'LICENSE' }] }),
            hugin: own(['pto_gen'], {
              kind: 'deb-set',
              parts: [
                { name: 'hugin-tools', version: '1.0-1', file: 'hugin-tools_1.0-1_amd64.deb', url: 'https://snapshot.debian.org/archive/debian/20230101T000000Z/pool/main/h/hugin-tools/hugin-tools_1.0-1_amd64.deb', sha256: sha(setDeb), size: setDeb.length },
                { name: 'base-files', version: '1.0', file: 'base-files_1.0_amd64.deb', url: 'https://snapshot.debian.org/archive/debian/20230101T000000Z/pool/main/b/base-files/base-files_1.0_amd64.deb', sha256: sha(baseDeb), size: baseDeb.length, keep: ['usr/share/common-licenses'] },
              ],
              run: { libraryPath: ['usr/lib/x86_64-linux-gnu'], path: ['usr/bin'] },
              drop: ['usr/share/doc', 'usr/share/man', 'usr/share/locale'],
              keepCopyright: true,
            }),
          },
        },
      },
    };
    const lines = [];
    const temporaryModes = [];
    const watching = (file, args, options) => {
      const copy = args.find((arg) => typeof arg === 'string' && arg.includes('verified-p-1'));
      if (copy !== undefined) temporaryModes.push(statSync(path.dirname(copy)).mode & 0o777);
      return run(file, args, options);
    };
    const deps = { manifest, download: () => Promise.reject(new Error('the network was used')), run: watching, systemTools: TOOLS, now: () => Date.now(), sleep: () => Promise.resolve(), identityOf: (pid) => Promise.resolve(pid === process.pid ? 'self' : undefined), env: {}, log: (line) => lines.push(line), progress: (line) => lines.push(line) };
    const done = await fetchTools({ root, platform: 'linux', arch: 'x64', from }, deps);
    return { done, lines, temporaryModes, platformDir: path.join(root, 'vendor', 'tools', 'linux-x64') };
  }

  it('fails a program that was packed without an execute bit, at the fetch and not at the resolver: nothing of that tool is put in place', async () => {
    const { done, platformDir } = await smallFetch({ progMode: 0o644 });
    const prog = done.results.find((r) => r.name === 'prog');
    assert.equal(prog.status, 'failed');
    assert.match(prog.message, /prog has no execute bit: the program was packed so; the manifest and the archive disagree/);
    assert.equal(existsSync(path.join(platformDir, 'prog')), false);
    assert.equal(done.results.find((r) => r.name === 'hugin').status, 'fetched', 'the others are fetched all the same');
  });

  it('says which links of a set lead to nothing, with their package, in a progress line and in the marker (the first real fetch shows them), and leaves them', async () => {
    const { done, lines, platformDir } = await smallFetch({ links: { 'usr/lib/nothing': 'not-there', 'usr/lib/libok.so.1': '../bin/pto_gen' } });
    assert.equal(done.exitCode, 0, lines.join('\n'));
    assert.ok(lines.includes('  hugin: 1 link leads to nothing in the unpacked set and is left as it is: usr/lib/nothing (hugin-tools)'), lines.join('\n'));
    assert.equal(JSON.parse(readFileSync(path.join(platformDir, 'hugin', MARKER), 'utf8')).danglingLinks, 1);
    assert.equal(lstatSync(path.join(platformDir, 'hugin', 'usr', 'lib', 'nothing')).isSymbolicLink(), true);
  });

  it('makes the command\'s temporary folder private (0700) while the packages are unpacked into it', async () => {
    const { temporaryModes } = await smallFetch();
    assert.deepEqual(temporaryModes, [0o700]);
  });
});
