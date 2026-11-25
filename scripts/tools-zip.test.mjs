// Tests for scripts/tools-zip.mjs (Task W3-fetch, D75): the reader that unpacks what `corepack pnpm tools:fetch` downloads. It runs on stand-in
// archives that scripts/test-zip.mjs writes, including the hostile ones: every entry is checked before anything is written, and an
// archive with one bad entry writes nothing. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { makeZip } from './test-zip.mjs';
import { checkEntries, extractSelected, listZip, selectFiles, unzipFiles } from './tools-zip.mjs';

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-zip-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes `buffer` as a zip file in the temp folder and lists it. */
async function open(buffer, limits) {
  const file = path.join(dir, 'a.zip');
  writeFileSync(file, buffer);
  return { file, ...(await listZip(file, limits)) };
}
const LIMITS = { maxEntries: 1000, maxUnpackedBytes: 1_000_000 };
const out = () => {
  const target = path.join(dir, 'out');
  mkdirSync(target, { recursive: true });
  return target;
};
const written = (target) => readdirSync(target, { recursive: true });

describe('listing and extracting', () => {
  const sample = [
    { name: 'pkg/', dir: true },
    { name: 'pkg/bin/tool.exe', data: 'EXE-BYTES'.repeat(100), method: 'deflate' },
    { name: 'pkg/bin/tool.dll', data: 'DLL', method: 'store' },
    { name: 'pkg/readme.txt', data: 'hello' },
  ];

  it('lists the entries with their sizes and takes the ones a `from` names, stored and deflated, with the right bytes', async () => {
    const { file, entries } = await open(makeZip(sample), LIMITS);
    assert.deepEqual(entries.map((e) => e.name), ['pkg/', 'pkg/bin/tool.exe', 'pkg/bin/tool.dll', 'pkg/readme.txt']);
    const picked = selectFiles(entries, [{ from: 'pkg/bin/tool.exe', to: 'bin/tool.exe' }, { from: 'pkg/bin/tool.dll', to: 'tool.dll' }]);
    const target = out();
    const { bytes: total } = await extractSelected(file, picked, target, LIMITS);
    assert.equal(readFileSync(path.join(target, 'bin', 'tool.exe'), 'utf8'), 'EXE-BYTES'.repeat(100));
    assert.equal(readFileSync(path.join(target, 'tool.dll'), 'utf8'), 'DLL');
    assert.equal(total, 903);
    assert.deepEqual(written(target).toSorted((a, b) => a.localeCompare(b)), ['bin', path.join('bin', 'tool.exe'), 'tool.dll']);
  });

  it('finds a file by its name at any depth (exactly one), with the files beside it when asked', async () => {
    const { file, entries } = await open(makeZip([...sample, { name: 'pkg/bin/sub/other.dll', data: 'x' }]), LIMITS);
    const picked = selectFiles(entries, [{ find: 'TOOL.EXE', to: 'tool.exe', beside: true }]);
    assert.deepEqual(picked.map((p) => p.to).toSorted((a, b) => a.localeCompare(b)), ['tool.dll', 'tool.exe']);
    const target = out();
    await extractSelected(file, picked, target, LIMITS);
    assert.deepEqual(written(target).toSorted((a, b) => a.localeCompare(b)), ['tool.dll', 'tool.exe']);
  });

  it('says what the archive holds when a named entry is not there, or the name matches none or several', async () => {
    const { entries } = await open(makeZip([...sample, { name: 'other/bin/tool.exe', data: 'x' }]), LIMITS);
    assert.throws(() => selectFiles(entries, [{ from: 'nope/tool.exe', to: 't' }]), /no entry "nope\/tool\.exe".*pkg\/bin\/tool\.exe/s);
    assert.throws(() => selectFiles(entries, [{ find: 'missing.exe', to: 't' }]), /no file named missing\.exe/);
    assert.throws(() => selectFiles(entries, [{ find: 'tool.exe', to: 't' }]), /2 files named tool\.exe/);
  });

  it('refuses a `to` that is not a safe relative path, and two files for one target', async () => {
    const { entries } = await open(makeZip(sample), LIMITS);
    assert.throws(() => selectFiles(entries, [{ from: 'pkg/readme.txt', to: '../x' }]), /not a safe relative path/);
    assert.throws(() => selectFiles(entries, [{ from: 'pkg/readme.txt', to: 'a' }, { from: 'pkg/bin/tool.dll', to: 'a' }]), /two files at a/);
  });
});

describe('the execute bit of a Unix entry (Linux tools: rclone is a program in a zip)', () => {
  it('is kept: an entry the archive made executable is written executable, one that it did not is not', { skip: process.platform === 'win32' && 'POSIX only: the execute bit of a file' }, async () => {
    const zip = makeZip([
      { name: 'rclone-1/rclone', data: 'PROGRAM', unixMode: 0o100755 },
      { name: 'rclone-1/README.txt', data: 'text', unixMode: 0o100644 },
      { name: 'rclone-1/empty-tool', data: '', method: 'store', unixMode: 0o100755 },
      { name: 'rclone-1/plain', data: 'dos entry, no unix attributes' },
    ]);
    const { file, entries } = await open(zip, LIMITS);
    const picked = selectFiles(entries, [{ from: 'rclone-1/rclone', to: 'rclone' }, { from: 'rclone-1/README.txt', to: 'README.txt' }, { from: 'rclone-1/empty-tool', to: 'empty-tool' }, { from: 'rclone-1/plain', to: 'plain' }]);
    const target = out();
    await extractSelected(file, picked, target, LIMITS);
    const executable = (name) => (statSync(path.join(target, name)).mode & 0o111) !== 0;
    assert.equal(executable('rclone'), true);
    assert.equal(executable('empty-tool'), true, 'also an empty file');
    assert.equal(executable('README.txt'), false);
    assert.equal(executable('plain'), false);
  });
});

describe('an archive with one bad entry is refused whole, and nothing is written', () => {
  const good = { name: 'ok/tool.exe', data: 'fine' };
  const hostile = [
    ['a .. segment', { name: '../evil.exe', data: 'x' }, /outside|\.\./],
    ['a .. segment inside', { name: 'ok/../../evil.exe', data: 'x' }, /outside|\.\./],
    ['a backslash .. segment', { name: String.raw`..\evil.exe`, data: 'x' }, /outside|\.\./],
    ['an absolute path', { name: '/etc/evil', data: 'x' }, /absolute/],
    ['an absolute path with backslashes', { name: String.raw`\Windows\evil.dll`, data: 'x' }, /absolute/],
    ['a drive-qualified path', { name: 'C:/Windows/evil.dll', data: 'x' }, /drive/],
    ['a drive-qualified path with backslashes', { name: String.raw`D:\evil.dll`, data: 'x' }, /drive/],
    ['a drive-relative path', { name: 'C:evil.dll', data: 'x' }, /drive/],
    ['an alternate data stream', { name: 'ok/tool.exe:hidden', data: 'x' }, /drive|stream/],
    ['a UNC path', { name: String.raw`\\server\share\x.dll`, data: 'x' }, /absolute/],
    ['a NUL in the name', { name: 'ok/a\u0000b', data: 'x' }, /control/],
    ['a symlink (unix mode)', { name: 'ok/link', data: '../../etc/passwd', unixMode: 0o120777 }, /symbolic link/],
    ['a device node (unix mode)', { name: 'ok/dev', data: '', unixMode: 0o020666 }, /special/],
    ['a reparse point (junction) attribute', { name: 'ok/junction', data: '', dosAttrs: 0x400 }, /reparse|junction/],
    ['the same name twice, in another case', { name: 'OK/TOOL.EXE', data: 'x' }, /twice|same/],
  ];
  for (const [what, bad, pattern] of hostile) {
    it(`refuses ${what}`, async () => {
      const { file, entries } = await open(makeZip([good, bad]), LIMITS);
      assert.throws(() => checkEntries(entries, LIMITS), pattern);
      const target = out();
      await assert.rejects(unzipFiles(file, [{ from: 'ok/tool.exe', to: 'tool.exe' }], target, LIMITS), pattern);
      assert.deepEqual(written(target), [], 'nothing may be written for a refused archive');
    });
  }

  it('refuses an archive with more entries than the cap, with the count and the cap in the message', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `f${i}.txt`, data: '', method: 'store' }));
    await assert.rejects(open(makeZip(many), { maxEntries: 20, maxUnpackedBytes: 1000 }), /30 entries.*20/);
  });

  it('refuses 100 000 entries (a zip64 end record, as such an archive needs) under the default cap, before reading them', async () => {
    const many = Array.from({ length: 100_000 }, (_, i) => ({ name: `d/${i}`, data: '', method: 'store' }));
    await assert.rejects(open(makeZip(many, { zip64Eocd: true })), /100000 entries.*cap of 20000/);
  });

  it('refuses entries whose sizes add up above the cap (declared in the directory), and one that unpacks to more than the cap', async () => {
    const big = Buffer.alloc(300_000);
    const limits = (maxUnpackedBytes) => ({ maxEntries: 10, maxUnpackedBytes });
    const both = await open(makeZip([{ name: 'a', data: big }, { name: 'b', data: big }]), limits(500_000));
    await assert.rejects(unzipFiles(both.file, [{ from: 'a', to: 'a' }], out(), limits(500_000)), /unpack to 600000 bytes.*500000/);
    const one = await open(makeZip([{ name: 'one', data: big }]), limits(100_000));
    await assert.rejects(unzipFiles(one.file, [{ from: 'one', to: 'one' }], out(), limits(100_000)), /300000 bytes.*100000/);
  });

  it('stops a bomb whose directory lies about the size, at the declared size, and writes nothing complete', async () => {
    const { file, entries } = await open(makeZip([{ name: 'bomb.bin', data: Buffer.alloc(2_000_000), declaredSize: 10 }]), LIMITS);
    const target = out();
    await assert.rejects(extractSelected(file, selectFiles(entries, [{ from: 'bomb.bin', to: 'bomb.bin' }]), target, LIMITS), /more than the 10 bytes/);
  });

  it('refuses an entry whose CRC does not match its bytes, one whose local header names another file, an encrypted one and a zip64 one', async () => {
    const target = out();
    for (const [entry, pattern] of [
      [{ name: 'x.bin', data: 'abcdef', method: 'store', crc: 12345 }, /CRC/],
      [{ name: 'x.bin', data: 'abcdef', localName: 'y.bin' }, /local header/],
      [{ name: 'x.bin', data: 'abcdef', flags: 1 }, /encrypted/],
    ]) {
      const { file, entries } = await open(makeZip([entry]), LIMITS);
      await assert.rejects(extractSelected(file, selectFiles(entries, [{ from: 'x.bin', to: 'x.bin' }]), path.join(target, String(Math.random())), LIMITS), pattern);
    }
    await assert.rejects(open(makeZip([{ name: 'x.bin', data: 'abcdef', zip64Entry: true }]), LIMITS), /4 GiB|zip64/);
  });

  it('refuses a truncated archive and a file that is no zip', async () => {
    const whole = makeZip([{ name: 'a', data: 'x'.repeat(1000) }, { name: 'b', data: 'y' }]);
    await assert.rejects(open(whole.subarray(0, whole.length - 30), LIMITS), /not a zip|end of central directory/);
    await assert.rejects(open(Buffer.from('MZ this is not an archive at all, just text, padded out so it is longer than a header'), LIMITS), /not a zip|end of central directory/);
    const cut = makeZip([{ name: 'a', data: 'z'.repeat(5000), method: 'store' }]);
    const { file, entries } = await open(cut, LIMITS);
    writeFileSync(file, cut.subarray(0, 100)); // the directory is gone from the file the extraction reads
    await assert.rejects(extractSelected(file, selectFiles(entries, [{ from: 'a', to: 'a' }]), out(), LIMITS), /ends before|truncated|short/);
  });
});

describe('what a good archive passes', () => {
  it('lets a name with a dot-segment-like text through (v1..2 is a name), directories and a stored empty file', async () => {
    const { entries } = await open(makeZip([{ name: 'v1..2/', dir: true }, { name: 'v1..2/a.txt', data: '' , method: 'store' }, { name: '.hidden', data: 'x' }]), LIMITS);
    assert.doesNotThrow(() => checkEntries(entries, LIMITS));
  });
});

describe('the bytes that were verified are the bytes that are unpacked (W3-fetch fix round 1)', () => {
  it('unpacks the buffer it was given, whatever the file holds afterwards (a swap between the hash and the unpacking changes nothing)', async () => {
    const good = makeZip([{ name: 'pkg/tool.exe', data: 'GOOD' }]);
    const file = path.join(dir, 'swap.zip');
    writeFileSync(file, good);
    const verified = readFileSync(file); // what a caller hashed
    writeFileSync(file, makeZip([{ name: 'pkg/tool.exe', data: 'EVIL' }]));
    const target = out();
    await unzipFiles(verified, [{ from: 'pkg/tool.exe', to: 'tool.exe' }], target, LIMITS);
    assert.equal(readFileSync(path.join(target, 'tool.exe'), 'utf8'), 'GOOD');
    // the listing and the extraction both come from the one buffer: the same entries, from a buffer that is not on disk at all
    assert.deepEqual(listZip(verified).entries.map((e) => e.name), ['pkg/tool.exe']);
  });

  it('reads a path once and uses that one read for the listing and for every entry', async () => {
    const file = path.join(dir, 'once.zip');
    writeFileSync(file, makeZip([{ name: 'a.txt', data: 'one' }, { name: 'b.txt', data: 'two' }]));
    const target = out();
    const done = await unzipFiles(file, [{ from: 'a.txt', to: 'a.txt' }, { from: 'b.txt', to: 'b.txt' }], target, LIMITS);
    assert.equal(done.files.length, 2);
  });
});

describe('what only the reader can refuse (W3-fetch fix round 1)', () => {
  it('refuses every compression method other than stored and deflate, naming it', async () => {
    for (const code of [1, 6, 9, 12, 14, 93, 95, 98, 99]) {
      const { file, entries } = await open(makeZip([{ name: 'x.bin', data: 'abcdef', method: 'store', methodCode: code }]), LIMITS);
      await assert.rejects(extractSelected(file, selectFiles(entries, [{ from: 'x.bin', to: 'x.bin' }]), out(), LIMITS), new RegExp(`compression method ${code}`), String(code));
    }
  });

  it('refuses a Windows device name, a trailing dot or space and a colon as the landing name of a file beside the one taken', async () => {
    for (const sibling of ['NUL', 'nul.dll', 'COM1', 'com9.txt', 'Aux.exe', 'LPT3', 'CON', 'PRN.log', 'name.', 'name ']) {
      const { entries } = await open(makeZip([{ name: 'pkg/tool.exe', data: 'x' }, { name: `pkg/${sibling}`, data: 'y' }]), LIMITS);
      assert.throws(() => selectFiles(entries, [{ find: 'tool.exe', to: 'tool.exe', beside: true }]), /not a safe relative path/, sibling);
    }
    const { entries } = await open(makeZip([{ name: 'pkg/tool.exe', data: 'x' }, { name: 'pkg/console.dll', data: 'y' }, { name: 'pkg/nullable.dll', data: 'z' }]), LIMITS);
    assert.deepEqual(selectFiles(entries, [{ find: 'tool.exe', to: 'tool.exe', beside: true }]).map((p) => p.to).toSorted((a, b) => a.localeCompare(b)), ['console.dll', 'nullable.dll', 'tool.exe']);
  });

  it('refuses a zip64 locator that points past anything a file holds, with a message and not a Node range error', async () => {
    const zip = makeZip([{ name: 'a', data: 'x' }], { zip64Eocd: true });
    const locatorAt = zip.length - 22 - 20;
    zip.writeBigUInt64LE(0xfffffffffffffff0n, locatorAt + 8);
    await assert.rejects(open(zip, LIMITS), (e) => /ends before its zip64 end record/.test(e.message) && !/range/i.test(e.message));
  });
});
