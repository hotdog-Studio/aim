// Tests for scripts/elf-needs.mjs: the reader of an ELF file's needed libraries and versioned symbols, the glibc floor
// check (glibc 2.35, GLIBCXX_3.4.30) and the check of a whole fetched tools folder. The files it reads are written byte by byte by scripts/elf-fixture.mjs, so every
// field is known; one case (Linux only, counted) reads the machine's own Node program and compares it with `readelf -V` where the machine has it. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { makeElf } from './elf-fixture.mjs';
import { bufferSource, checkPath, compareVersions, FLOOR, fileSource, main, parseElf, versionProblems } from './elf-needs.mjs';

const LIBC = (...names) => ({ file: 'libc.so.6', names });
const NEEDED = ['libc.so.6', 'libm.so.6', 'libstdc++.so.6'];
const parse = (bytes) => parseElf(bufferSource(bytes));
const at = (...parts) => parts;

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-elf-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('reading an ELF file', () => {
  const file = () => makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.2.5', 'GLIBC_2.28'), { file: 'libstdc++.so.6', names: ['GLIBCXX_3.4.21', 'CXXABI_1.3.8'] }] });

  it('gives the needed libraries and every version asked of each, in the order of the file', () => {
    const elf = parse(file());
    assert.equal(elf.ok, true);
    assert.deepEqual(elf.needed, NEEDED);
    assert.deepEqual(elf.versions, [
      { file: 'libc.so.6', name: 'GLIBC_2.2.5' },
      { file: 'libc.so.6', name: 'GLIBC_2.28' },
      { file: 'libstdc++.so.6', name: 'GLIBCXX_3.4.21' },
      { file: 'libstdc++.so.6', name: 'CXXABI_1.3.8' },
    ]);
    assert.equal(elf.dynamic, true);
    assert.deepEqual([elf.bits, elf.machine], [64, 'x86-64']);
  });

  it('says the machine: x86-64 and AArch64 are named, any other is its number', () => {
    assert.equal(parse(makeElf({ machine: 0xb7 })).machine, 'AArch64');
    assert.equal(parse(makeElf({ machine: 0x28 })).machine, 'machine 40');
  });

  it('reads the same answer from a 32-bit file and from both byte orders (the loader\'s own view of the file, not the section headers: there are none)', () => {
    const want = parse(file());
    for (const options of [{ bits: 32 }, { bigEndian: true }, { bits: 32, bigEndian: true }]) {
      const elf = parse(makeElf({ ...options, needed: NEEDED, verneed: [LIBC('GLIBC_2.2.5', 'GLIBC_2.28'), { file: 'libstdc++.so.6', names: ['GLIBCXX_3.4.21', 'CXXABI_1.3.8'] }] }));
      assert.deepEqual([elf.needed, elf.versions], [want.needed, want.versions], JSON.stringify(options));
      assert.equal(elf.bits, options.bits ?? 64);
    }
  });

  it('reads a static program (Go\'s: no dynamic table) as one that needs nothing', () => {
    const elf = parse(makeElf({ dynamic: false }));
    assert.deepEqual([elf.ok, elf.needed, elf.versions, elf.dynamic], [true, [], [], false]);
  });

  it('reads a file with no program headers (a relocatable object, a .o file, which the loader never sees) as one that needs nothing', () => {
    const object = makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.99')] });
    object.writeUInt16LE(0, 0x38);
    assert.deepEqual(parse(object), { ok: true, bits: 64, machine: 'x86-64', dynamic: false, needed: [], versions: [] });
  });

  it('reads a dynamic file that asks for no versions (no version-needs table)', () => {
    const elf = parse(makeElf({ needed: ['libz.so.1'] }));
    assert.deepEqual([elf.ok, elf.needed, elf.versions], [true, ['libz.so.1'], []]);
  });

  it('says it is no ELF file for text, an empty file and a file shorter than its magic number', () => {
    for (const bytes of [Buffer.from('#!/bin/sh\necho hi\n'), Buffer.alloc(0), Buffer.from([0x7f, 0x45, 0x4c])]) {
      assert.deepEqual(parse(bytes), { ok: false, reason: 'not an ELF file' });
    }
  });

  it('refuses a header with a class or a byte order it does not know, and a truncated file, with a reason and no throw', () => {
    const bad = makeElf({ needed: NEEDED });
    bad[4] = 3;
    assert.match(parse(bad).reason, /class 3/);
    const order = makeElf({ needed: NEEDED });
    order[5] = 9;
    assert.match(parse(order).reason, /byte order 9/);
    const whole = file();
    for (const cut of [20, 70, whole.length - 60, whole.length - 1]) {
      const result = parse(whole.subarray(0, cut));
      assert.equal(result.ok, false, `cut at ${cut}`);
      assert.match(result.reason, /ends before|not in the file|no segment/, `cut at ${cut}`);
    }
  });

  it('does not trust a table that lies about its size: a count past the data and a string table larger than the file end in a reason, quickly', () => {
    const many = makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')], verneedNum: 60_000 });
    assert.equal(parse(many).ok, false);
    assert.match(parse(many).reason, /ends before|not in the file|version-needs/);
    const huge = makeElf({ needed: NEEDED, strsz: 2 ** 40 });
    assert.match(parse(huge).reason, /string table/);
  });
});

describe('comparing versions and the floor', () => {
  it('compares numbers, not text (2.4 is below 2.36, 2.100 above), and pads what is missing with zeros', () => {
    assert.ok(compareVersions([2, 4], [2, 36]) < 0);
    assert.ok(compareVersions([2, 100], [2, 36]) > 0);
    assert.equal(compareVersions([2, 36], [2, 36, 0]), 0);
    assert.ok(compareVersions([3, 4, 30], [3, 4, 21]) > 0);
  });

  it('is glibc 2.35 and GLIBCXX_3.4.30 (Ubuntu 22.04\'s glibc and GCC 12), with the libstdc++ ABI of the same GCC', () => {
    assert.deepEqual(FLOOR, { GLIBC: [2, 35], GLIBCXX: [3, 4, 30], CXXABI: [1, 3, 13] });
  });

  it('accepts GLIBC_2.35 and refuses GLIBC_2.36, the next glibc', () => {
    assert.deepEqual(versionProblems([{ file: 'libc.so.6', name: 'GLIBC_2.35' }]), []);
    assert.deepEqual(versionProblems([{ file: 'libc.so.6', name: 'GLIBC_2.36' }]), ['asks for GLIBC_2.36 of libc.so.6, above the floor GLIBC_2.35']);
  });

  it('passes what is at or below the floor, and ignores GLIBC_PRIVATE and the version families it has no floor for', () => {
    const v = (...names) => names.map((name) => ({ file: 'libc.so.6', name }));
    assert.deepEqual(versionProblems(v('GLIBC_2.2.5', 'GLIBC_2.35', 'GLIBCXX_3.4.30', 'CXXABI_1.3.13', 'GLIBC_PRIVATE', 'GCC_4.5.0', 'GCC_99.0', 'OPENSSL_3.0.0', 'GLIBC_ABI_DT_RELR')), []);
  });

  it('names the file, the version and the floor for each one above it', () => {
    const problems = versionProblems([{ file: 'libc.so.6', name: 'GLIBC_2.38' }, { file: 'libstdc++.so.6', name: 'GLIBCXX_3.4.31' }, { file: 'libstdc++.so.6', name: 'CXXABI_1.3.14' }, { file: 'libc.so.6', name: 'GLIBC_2.37' }]);
    assert.deepEqual(problems, [
      'asks for GLIBC_2.38 of libc.so.6, above the floor GLIBC_2.35',
      'asks for GLIBCXX_3.4.31 of libstdc++.so.6, above the floor GLIBCXX_3.4.30',
      'asks for CXXABI_1.3.14 of libstdc++.so.6, above the floor CXXABI_1.3.13',
      'asks for GLIBC_2.37 of libc.so.6, above the floor GLIBC_2.35',
    ]);
  });

  it('takes a floor of its own', () => {
    assert.equal(versionProblems([{ file: 'libc.so.6', name: 'GLIBC_2.30' }], { GLIBC: [2, 28] }).length, 1);
  });
});

describe('checking a folder of fetched tools', () => {
  const write = (name, bytes) => {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), bytes);
  };

  it('checks every ELF file at any depth, skips what is no ELF file (scripts, licences, text), and reports each problem under its path', async () => {
    write('ok/bin/prog', makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')] }));
    write('ok/usr/lib/x86_64-linux-gnu/libexpat.so.1.8.10', makeElf({ needed: ['libc.so.6'], verneed: [LIBC('GLIBC_2.35')] }));
    write('bad/usr/lib/x86_64-linux-gnu/libexpat.so.1.8.10', makeElf({ needed: ['libc.so.6'], verneed: [LIBC('GLIBC_2.36')] }));
    write('bad/usr/lib/libnew.so.1', makeElf({ needed: ['libc.so.6'], verneed: [LIBC('GLIBC_2.38')] }));
    write('bad/usr/bin/newcpp', makeElf({ needed: ['libstdc++.so.6'], verneed: [{ file: 'libstdc++.so.6', names: ['GLIBCXX_3.4.32'] }] }));
    write('static/restic', makeElf({ dynamic: false }));
    write('LICENSE', 'text');
    write('ok/script.sh', '#!/bin/sh\n');
    write('broken/cut.so', makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')] }).subarray(0, 100));
    const done = await checkPath(dir);
    assert.equal(done.files, 9);
    assert.equal(done.elf, 7);
    assert.deepEqual(done.problems.map((p) => [p.file, p.problem]).toSorted((a, b) => a[0].localeCompare(b[0])), [
      ['bad/usr/bin/newcpp', 'asks for GLIBCXX_3.4.32 of libstdc++.so.6, above the floor GLIBCXX_3.4.30'],
      ['bad/usr/lib/libnew.so.1', 'asks for GLIBC_2.38 of libc.so.6, above the floor GLIBC_2.35'],
      ['bad/usr/lib/x86_64-linux-gnu/libexpat.so.1.8.10', 'asks for GLIBC_2.36 of libc.so.6, above the floor GLIBC_2.35'],
      ['broken/cut.so', `is an ELF file that cannot be read: ${parse(makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')] }).subarray(0, 100)).reason}`],
    ]);
    assert.equal(done.highest.GLIBC.join('.'), '2.38', 'the highest of each family it saw');
  });

  it('does not follow a link (a symbolic link is the file it names, which is read where it is)', async () => {
    write('real/libbad.so.1', makeElf({ needed: ['libc.so.6'], verneed: [LIBC('GLIBC_2.40')] }));
    try {
      symlinkSync('libbad.so.1', path.join(dir, 'real', 'libbad.so'));
    } catch {
      return; // the account may not make a link (Windows without Developer Mode): the rest is the same walk
    }
    const done = await checkPath(dir);
    assert.equal(done.files, 1, 'the link is not a second file');
    assert.equal(done.problems.length, 1);
  });

  it('says a file named directly that is not an ELF file is a problem, and one that is fine is not', async () => {
    write('a.txt', 'hello');
    write('b.so', makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')] }));
    assert.deepEqual((await checkPath(path.join(dir, 'a.txt'))).problems, [{ file: 'a.txt', problem: 'is not an ELF file' }]);
    assert.deepEqual((await checkPath(path.join(dir, 'b.so'))).problems, []);
  });

  it('refuses a folder that is not there, and an empty folder (nothing was fetched is not "all within the floor")', async () => {
    await assert.rejects(checkPath(path.join(dir, 'nowhere')), /nowhere/);
    mkdirSync(path.join(dir, 'empty'));
    assert.deepEqual((await checkPath(path.join(dir, 'empty'))).problems, [{ file: '.', problem: 'holds no ELF file: nothing was checked' }]);
  });
});

describe('the command', () => {
  const io = () => {
    const lines = [];
    return { lines, log: (line) => lines.push(line), error: (line) => lines.push(line) };
  };
  const folderWith = (...files) => {
    for (const [name, bytes] of files) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), bytes);
    }
    return dir;
  };

  it('exits 0 and says how many files it read when every ELF file is within the floor', async () => {
    const out = io();
    const target = folderWith(at('prog', makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')] })), at('LICENSE', 'x'));
    assert.equal(await main([target], out), 0);
    assert.match(out.lines.join('\n'), /elf-needs: 2 files, 1 ELF, within the floor \(GLIBC_2\.35, GLIBCXX_3\.4\.30, CXXABI_1\.3\.13\); the highest asked: GLIBC_2\.28/);
  });

  it('exits 1 and prints one line per problem, then the count', async () => {
    const out = io();
    const target = folderWith(at('lib/libnew.so', makeElf({ needed: ['libc.so.6'], verneed: [LIBC('GLIBC_2.38')] })));
    assert.equal(await main([target], out), 1);
    assert.equal(out.lines[0], 'lib/libnew.so: asks for GLIBC_2.38 of libc.so.6, above the floor GLIBC_2.35');
    assert.match(out.lines.at(-1), /elf-needs: 1 problem in 1 file/);
  });

  it('prints each ELF file\'s needs with --verbose', async () => {
    const out = io();
    const target = folderWith(at('prog', makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')] })));
    assert.equal(await main(['--verbose', target], out), 0);
    assert.match(out.lines[0], /^prog: x86-64, needs libc\.so\.6, libm\.so\.6, libstdc\+\+\.so\.6; asks GLIBC_2\.28$/);
  });

  it('exits 2 for an option it does not know, and for a folder that is not there', async () => {
    const out = io();
    assert.equal(await main(['--nope'], out), 2);
    assert.match(out.lines.join('\n'), /usage: elf-needs\.mjs/);
    assert.equal(await main([path.join(dir, 'nowhere')], io()), 2);
  });

  it('takes the tools folder of this machine\'s key when it is given none (the one AIM_BUNDLED_TOOLS_DIR names, else vendor/tools/<platform>-<arch>)', async () => {
    const out = io();
    const named = path.join(dir, 'tools');
    mkdirSync(named);
    writeFileSync(path.join(named, 'prog'), makeElf({ needed: NEEDED, verneed: [LIBC('GLIBC_2.28')] }));
    assert.equal(await main([], { ...out, root: dir, platform: 'linux', arch: 'x64', env: { AIM_BUNDLED_TOOLS_DIR: named } }), 0);
    const repo = path.join(dir, 'repo');
    mkdirSync(path.join(repo, 'vendor', 'tools', 'linux-arm64'), { recursive: true });
    assert.equal(await main([], { ...io(), root: repo, platform: 'linux', arch: 'arm64', env: {} }), 1, 'an empty folder is a problem');
    assert.equal(await main([], { ...io(), root: path.join(dir, 'none'), platform: 'linux', arch: 'x64', env: {} }), 2, 'no folder: nothing was fetched');
  });
});

describe('the machine\'s own Node program, a real ELF file', { skip: process.platform !== 'linux' && 'Linux only: the node program of this machine is an ELF file' }, () => {
  it('has libc among its needs and a glibc version that readelf -V says too (when the machine has readelf)', () => {
    const source = fileSource(process.execPath);
    const elf = parseElf(source);
    source.close();
    assert.equal(elf.ok, true);
    assert.ok(elf.needed.some((name) => name.startsWith('libc.so.')), elf.needed.join(', '));
    assert.ok(elf.versions.some((v) => v.name.startsWith('GLIBC_2.')), 'it asks for some glibc version');
    const readelf = ['/usr/bin/readelf', '/bin/readelf'].find((candidate) => existsSync(candidate));
    if (readelf === undefined) return;
    const said = new Set(execFileSync(readelf, ['-V', '--wide', process.execPath], { encoding: 'utf8', maxBuffer: 64_000_000 }).match(/Name: (\S+)/g)?.map((line) => line.slice(6)));
    for (const { name } of elf.versions) assert.ok(said.has(name), `readelf lists ${name}`);
    assert.equal(elf.versions.filter((v) => v.name !== 'GLIBC_PRIVATE').length > 0, true);
  });
});
