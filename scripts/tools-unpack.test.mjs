// Tests for scripts/tools-unpack.mjs (Task 230a, design 6.8): what the fetch does with a tar, a .deb, a .bz2 and a set of Debian packages, with the system's tar,
// dpkg-deb and bzip2 started by absolute path with argument arrays. Here the programs are the fakes of scripts/test-linux-fakes.mjs (so every machine runs every rule:
// the arguments, the member and size rules, the merge of a set, what is dropped, what is kept); scripts/tools-unpack-real.test.mjs runs the real programs on real
// archives on Linux. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fakeBz2, fakeDeb, fakeTar, fakeUnpackRun, SYSTEM_TOOLS } from './test-linux-fakes.mjs';
import { createSetUnpacker, findSystemTool, resolveSystemTools, SYSTEM_DIRS, systemToolProblem, unpackBz2, unpackEnv, unpackMembers, UNPACK_TIMEOUT_MS } from './tools-unpack.mjs';

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
const LIMITS = { maxEntries: 100, maxUnpackedBytes: 1_000_000 };
const names = (dir) => readdirSync(dir, { recursive: true }).map((n) => n.replaceAll('\\', '/')).toSorted();

let work;
let tmp;
let stage;
let count = 0;
/** A new temporary folder and a stage beside it, which are also `tmp` and `stage` from now on (a call that fails leaves its own behind, so each call has its own). */
const fresh = () => {
  count += 1;
  const base = path.join(work, `run-${count}`);
  mkdirSync(path.join(base, 'tmp'), { recursive: true });
  tmp = path.join(base, 'tmp');
  stage = path.join(base, 'stage');
  return { tmp, stage };
};
beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'aim-unpack-test-'));
  fresh();
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe('the system tools the unpack starts', () => {
  it('are looked for in three fixed system folders and nowhere else (never by PATH), one answer for each name', () => {
    assert.deepEqual(SYSTEM_DIRS, ['/usr/local/bin', '/usr/bin', '/bin']);
    const here = new Set(['/usr/bin/tar', '/bin/gzip', '/usr/local/bin/xz', '/usr/bin/xz', '/opt/bzip2']);
    const exists = (p) => here.has(p);
    assert.equal(findSystemTool('tar', exists), '/usr/bin/tar');
    assert.equal(findSystemTool('gzip', exists), '/bin/gzip');
    assert.equal(findSystemTool('xz', exists), '/usr/local/bin/xz', 'the first folder wins');
    assert.equal(findSystemTool('bzip2', exists), undefined);
    assert.deepEqual(resolveSystemTools('linux', exists), { tar: '/usr/bin/tar', gzip: '/bin/gzip', xz: '/usr/local/bin/xz' });
    assert.deepEqual(resolveSystemTools('win32', () => true), {}, 'only Linux unpacks these kinds');
    assert.deepEqual(resolveSystemTools('darwin', () => true), {});
  });

  it('run with a clean environment: PATH is the system folders alone (tar finds gzip and xz there), the locale is C', () => {
    assert.deepEqual(unpackEnv(), { PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C' });
  });

  it('refuse a kind whose program is missing, with a sentence that names the Debian package to install in the image', () => {
    assert.equal(systemToolProblem('tar.gz', SYSTEM_TOOLS), undefined);
    assert.equal(systemToolProblem('zip', {}), undefined, 'a zip needs none');
    assert.equal(systemToolProblem('msi-admin', {}), undefined);
    assert.match(systemToolProblem('tar.xz', { tar: '/usr/bin/tar' }), /xz.*package xz-utils.*install/s);
    assert.match(systemToolProblem('bz2', {}), /bzip2.*package bzip2/s);
    assert.match(systemToolProblem('deb', {}), /dpkg-deb.*package dpkg/s);
    assert.match(systemToolProblem('deb-set', {}), /dpkg-deb.*package dpkg/s);
    assert.match(systemToolProblem('tar.gz', { tar: '/usr/bin/tar' }), /gzip.*package gzip/s);
    assert.match(systemToolProblem('tar.xz', {}), /tar, xz.*packages tar, xz-utils/s, 'two missing: both named');
  });
});

describe('a tar (gz or xz) or a .deb: the named members only', () => {
  const MEMBERS = fakeTar({ 'top/bin/prog': { data: 'PROGRAM', mode: 0o755 }, 'top/LICENSE': { data: 'LICENCE' }, 'top/other': { data: 'not taken' } });
  const FILES = [{ from: 'top/bin/prog', to: 'bin/prog' }, { from: 'top/LICENSE', to: 'LICENSE' }];
  const members = (over = {}) => ({ kind: 'tar.gz', buffer: MEMBERS, sha256: sha(MEMBERS), file: 'top-1.tar.gz', files: FILES, limits: LIMITS, ...fresh(), tools: SYSTEM_TOOLS, ...over });

  it('starts the system tar by its absolute path with an argument array: gzip, the verified copy, the folder, the exact member names after `--`', async () => {
    const { run, calls } = fakeUnpackRun();
    const done = await unpackMembers({ ...members(), run });
    assert.equal(calls.length, 1);
    const { file, args, options } = calls[0];
    assert.equal(file, '/usr/bin/tar');
    const copy = path.join(tmp, 'verified-top-1.tar.gz');
    const extracted = path.join(tmp, 'extracted');
    assert.deepEqual(args, ['-x', '-z', '-f', copy, '-C', extracted, '--no-same-owner', '--no-same-permissions', '--no-wildcards', '--', 'top/bin/prog', 'top/LICENSE']);
    assert.deepEqual(options, { timeout: UNPACK_TIMEOUT_MS, env: unpackEnv() });
    assert.deepEqual(done.files.map((f) => f.to), ['bin/prog', 'LICENSE']);
    assert.deepEqual(done.files.map((f) => f.size), [7, 7]);
    assert.equal(done.files[0].sha256, sha('PROGRAM'));
    assert.equal(readFileSync(path.join(stage, 'bin', 'prog'), 'utf8'), 'PROGRAM');
    assert.deepEqual(names(stage), ['LICENSE', 'bin', 'bin/prog'], 'only the named members land, at the manifest\'s paths');
  });

  it('uses -J for a tar.xz and starts nothing for a member that was not asked for', async () => {
    const { run, calls } = fakeUnpackRun();
    await unpackMembers({ ...members({ kind: 'tar.xz', file: 'top-1.tar.xz' }), run });
    assert.equal(calls[0].args[1], '-J');
  });

  it('says what tar said when a member is not in the archive, and what it could not start', async () => {
    const asked = [{ from: 'top/missing', to: 'x' }];
    await assert.rejects(unpackMembers({ ...members({ files: asked }), ...fakeUnpackRun() }), /tar failed \(exit 2\).*top\/missing: Not found in archive/s);
    await assert.rejects(unpackMembers({ ...members(), run: () => Promise.resolve({ status: null, error: Object.assign(new Error('the program did not finish within 600 s'), { code: 'ETIMEDOUT' }) }) }), /tar could not be run on top-1\.tar\.gz \(the program did not finish within 600 s\)/);
  });

  it('refuses a member that is not a regular file once unpacked (a folder), and a member over the size cap', async () => {
    const folder = fakeTar({ 'top/bin/prog': { dir: true } });
    await assert.rejects(unpackMembers({ ...members({ buffer: folder, sha256: sha(folder), files: [FILES[0]] }), ...fakeUnpackRun() }), /top\/bin\/prog is not a regular file in the archive/);
    await assert.rejects(unpackMembers({ ...members({ limits: { maxEntries: 100, maxUnpackedBytes: 10 } }), ...fakeUnpackRun() }), /more than 10 bytes: refused/);
  });

  it('refuses bytes that are not the ones that were verified, before anything is started', async () => {
    const { run, calls } = fakeUnpackRun();
    await assert.rejects(unpackMembers({ ...members({ sha256: sha('other bytes') }), run }), /changed after it was verified/);
    assert.equal(calls.length, 0);
  });

  it('takes a .deb whole with dpkg-deb -x and picks its members: usr/bin/dnglab becomes dnglab', async () => {
    const deb = fakeDeb({ 'usr/bin/dnglab': { data: 'DNGLAB', mode: 0o755 }, 'usr/share/doc/dnglab/copyright': 'c' });
    const { run, calls } = fakeUnpackRun();
    const done = await unpackMembers({ kind: 'deb', buffer: deb, sha256: sha(deb), file: 'dnglab_1_amd64.deb', files: [{ from: 'usr/bin/dnglab', to: 'dnglab' }], limits: LIMITS, tmp, stage, tools: SYSTEM_TOOLS, run });
    assert.deepEqual(calls[0].args, ['-x', path.join(tmp, 'verified-dnglab_1_amd64.deb'), path.join(tmp, 'extracted')]);
    assert.equal(calls[0].file, '/usr/bin/dpkg-deb');
    assert.deepEqual(done.files.map((f) => f.to), ['dnglab']);
    assert.deepEqual(names(stage), ['dnglab']);
  });

  it('refuses a .deb member that is reached through a link in a folder above it (usr/bin a link to a folder outside), and moves nothing', async () => {
    const outside = path.join(work, 'machine-usr-bin');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'dnglab'), 'THE MACHINES OWN');
    const deb = fakeDeb({ 'usr/share/x': 'x' });
    const fake = fakeUnpackRun();
    // After dpkg-deb -x, usr/bin is a link to the folder outside ('junction' is a link a Windows account may make without a privilege; on Linux it is an ordinary symbolic link)
    const run = async (file, args, options) => {
      const answer = await fake.run(file, args, options);
      symlinkSync(outside, path.join(args[2], 'usr', 'bin'), 'junction');
      return answer;
    };
    await assert.rejects(unpackMembers({ kind: 'deb', buffer: deb, sha256: sha(deb), file: 'dnglab_1_amd64.deb', files: [{ from: 'usr/bin/dnglab', to: 'dnglab' }], limits: LIMITS, tmp, stage, tools: SYSTEM_TOOLS, run }), /usr\/bin\/dnglab is reached through a link: refused/);
    assert.equal(readFileSync(path.join(outside, 'dnglab'), 'utf8'), 'THE MACHINES OWN', 'the file outside was not moved');
    assert.equal(existsSync(path.join(stage, 'dnglab')), false);
  });

  it('accepts a .deb member under a folder whose name only begins with two dots (..cache), and still refuses one that leaves the unpacked folder (../x)', async () => {
    const deb = fakeDeb({ '..cache/dnglab': { data: 'DNGLAB', mode: 0o755 } });
    const fake = fakeUnpackRun();
    const run = async (file, args, options) => {
      const answer = await fake.run(file, args, options);
      writeFileSync(path.join(args[2], '..', 'x'), 'beside the unpacked folder');
      return answer;
    };
    const attempt = (from, to) => unpackMembers({ kind: 'deb', buffer: deb, sha256: sha(deb), file: 'dnglab_1_amd64.deb', files: [{ from, to }], limits: LIMITS, tmp, stage, tools: SYSTEM_TOOLS, run });
    const done = await attempt('..cache/dnglab', 'dnglab');
    assert.deepEqual(done.files.map((f) => f.to), ['dnglab']);
    fresh();
    await assert.rejects(attempt('../x', 'x'), /is reached through a link: refused/);
    assert.equal(existsSync(path.join(stage, 'x')), false);
  });

  it('refuses a kind it does not know', async () => {
    await assert.rejects(unpackMembers({ ...members({ kind: 'rar' }), ...fakeUnpackRun() }), /cannot unpack a rar/);
  });
});

describe('a bz2: one compressed program', () => {
  const BYTES = fakeBz2('RESTIC-PROGRAM');
  const bz2 = (over = {}) => ({ buffer: BYTES, sha256: sha(BYTES), file: 'restic_1_linux_amd64.bz2', output: 'restic', limits: { maxEntries: 1, maxUnpackedBytes: 1000 }, ...fresh(), tools: SYSTEM_TOOLS, ...over });

  it('runs the system bzip2 on the verified copy and lands the result as the output name', async () => {
    const { run, calls } = fakeUnpackRun();
    const done = await unpackBz2({ ...bz2(), run });
    assert.equal(calls[0].file, '/usr/bin/bzip2');
    assert.deepEqual(calls[0].args, ['-d', '--', path.join(tmp, 'verified-restic_1_linux_amd64.bz2')]);
    assert.deepEqual(done.files, [{ to: 'restic', size: 14, sha256: sha('RESTIC-PROGRAM') }]);
    assert.equal(readFileSync(path.join(stage, 'restic'), 'utf8'), 'RESTIC-PROGRAM');
  });

  it('refuses a result over the size cap, and says what bzip2 said when it fails', async () => {
    await assert.rejects(unpackBz2({ ...bz2({ limits: { maxEntries: 1, maxUnpackedBytes: 5 } }), ...fakeUnpackRun() }), /unpacks to 14 bytes, over the cap of 5/);
    const bad = Buffer.from('not bzip2');
    await assert.rejects(unpackBz2({ ...bz2({ buffer: bad, sha256: sha(bad) }), ...fakeUnpackRun() }), /bzip2 failed \(exit 2\).*is not a bzip2 file/s);
  });
});

describe('a set of Debian packages merged into one folder', () => {
  const tool = { limits: { maxEntries: 100, maxUnpackedBytes: 100_000 }, drop: ['usr/share/doc', 'usr/share/man', 'usr/share/locale'], keepCopyright: true, run: { libraryPath: ['usr/lib/x86_64-linux-gnu'], path: ['usr/bin'] } };
  const part = (name, bytes) => ({ part: { name, version: '1.0', file: `${name}_1.0_amd64.deb`, sha256: sha(bytes), size: bytes.length }, bytes });
  const DEBS = {
    tools: fakeDeb({ 'usr/bin/tool': { data: 'TOOL', mode: 0o755 }, 'usr/lib/x86_64-linux-gnu/libb.so.1.0': 'LIBB', 'usr/share/doc/tools/copyright': 'COPY-TOOLS', 'usr/share/doc/tools/changelog.gz': 'CHANGES', 'usr/share/man/man1/tool.1.gz': 'MAN', 'usr/share/locale/de/LC_MESSAGES/x.mo': 'MO' }),
    libb: fakeDeb({ 'usr/lib/x86_64-linux-gnu/libc.so.2': 'LIBC', 'usr/share/doc/libb/copyright': 'COPY-LIBB' }),
    liblink: fakeDeb({ 'usr/lib/x86_64-linux-gnu/libz.so.9.9': 'LIBZ' }),
  };
  const unpacker = (over = {}) => createSetUnpacker({ tool, ...fresh(), tools: SYSTEM_TOOLS, ...fakeUnpackRun(), ...over });

  it('puts every package into one folder, keeps Debian\'s layout, and drops doc, man and locale except each package\'s own copyright file', async () => {
    const { run, calls } = fakeUnpackRun();
    const set = createSetUnpacker({ tool, ...fresh(), tools: SYSTEM_TOOLS, run });
    const first = await set.add(...Object.values(part('tools', DEBS.tools)));
    const second = await set.add(...Object.values(part('libb', DEBS.libb)));
    const done = await set.finish();
    assert.deepEqual(names(stage), ['usr', 'usr/bin', 'usr/bin/tool', 'usr/lib', 'usr/lib/x86_64-linux-gnu', 'usr/lib/x86_64-linux-gnu/libb.so.1.0', 'usr/lib/x86_64-linux-gnu/libc.so.2', 'usr/share', 'usr/share/doc', 'usr/share/doc/libb', 'usr/share/doc/libb/copyright', 'usr/share/doc/tools', 'usr/share/doc/tools/copyright']);
    assert.equal(readFileSync(path.join(stage, 'usr', 'share', 'doc', 'tools', 'copyright'), 'utf8'), 'COPY-TOOLS');
    assert.deepEqual(first, { name: 'tools', version: '1.0', file: 'tools_1.0_amd64.deb', sha256: sha(DEBS.tools), bytes: DEBS.tools.length, copyright: true });
    assert.equal(second.copyright, true);
    assert.equal(done.entries, 18 + 8, 'every entry the packages hold is counted (folders too), the dropped ones as well');
    assert.equal(done.bytes, 4 + 4 + 10 + 7 + 3 + 2 + 4 + 9, 'and so is every byte');
    assert.equal(done.kept, 5, 'what stays: the files and links that were placed');
    assert.equal(done.keptBytes, 4 + 4 + 10 + 4 + 9, 'and the bytes of the files that stay');
    assert.deepEqual(calls.map((c) => c.args[0]), ['-x', '-x']);
    assert.equal(calls[0].file, '/usr/bin/dpkg-deb');
    assert.deepEqual(names(tmp), [], 'the copies and the unpacked folders are removed as the set goes');
  });

  it('keeps no copyright file when keepCopyright is false, and says a package has none when its doc folder is not a folder of its own', async () => {
    const set = unpacker({ tool: { ...tool, keepCopyright: false } });
    const added = await set.add(...Object.values(part('tools', DEBS.tools)));
    assert.equal(added.copyright, false);
    assert.ok(!existsSync(path.join(stage, 'usr', 'share')));
    const nodoc = unpacker({ tool });
    assert.equal((await nodoc.add(...Object.values(part('liblink', DEBS.liblink)))).copyright, false, 'a package with no usr/share/doc/<package>/copyright');
  });

  it('refuses a file that two packages both carry, and names both', async () => {
    const twin = fakeDeb({ 'usr/bin/tool': 'ANOTHER' });
    const set = unpacker();
    await set.add(...Object.values(part('tools', DEBS.tools)));
    await assert.rejects(set.add(...Object.values(part('twin', twin))), /usr\/bin\/tool is in both tools and twin/);
  });

  it('refuses a set that holds more entries or more bytes than its caps, counting what is dropped', async () => {
    await assert.rejects(unpacker({ tool: { ...tool, limits: { maxEntries: 5, maxUnpackedBytes: 100_000 } } }).add(...Object.values(part('tools', DEBS.tools))), /more than 5 entries/);
    await assert.rejects(unpacker({ tool: { ...tool, limits: { maxEntries: 100, maxUnpackedBytes: 20 } } }).add(...Object.values(part('tools', DEBS.tools))), /more than 20 bytes/);
  });

  it('refuses bytes that are not the verified ones, and says which package dpkg-deb could not unpack', async () => {
    const set = unpacker();
    await assert.rejects(set.add({ ...part('tools', DEBS.tools).part, sha256: sha('x') }, DEBS.tools), /tools_1\.0_amd64\.deb changed after it was verified/);
    const failing = unpacker({ ...fakeUnpackRun({ fail: { 'dpkg-deb': { status: 2, stderr: 'dpkg-deb: error: not a Debian format archive' } } }) });
    await assert.rejects(failing.add(...Object.values(part('tools', DEBS.tools))), /dpkg-deb failed \(exit 2\) on tools_1\.0_amd64\.deb.*not a Debian format archive/s);
  });
});
