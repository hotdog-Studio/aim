// Tests for scripts/pe-needs.mjs (Task w3vcrt): the reader of a PE image's import tables and the guard that says which DLLs a Windows program needs that are
// neither beside it nor Windows' own. Every PE here is made of bytes built in the test (scripts/test-pe.mjs): no program is downloaded and no real folder of
// tools is an input. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  addonNeeds, bufferSource, checkToolsFolder, describeNeeds, fixOf, importsOf, isWindowsOwn, machineOf, main, meets, PeError, programFile, programNeeds, readHeaders, toolNeeds, toolNeedsMessage, WINDOWS_OWN, withFileSource,
} from './pe-needs.mjs';
import { buildPe, peBytes } from './test-pe.mjs';
import { MARKER } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const imported = (options) => importsOf(bufferSource(peBytes(options)));

describe('the reader of a PE image', () => {
  it('reads the load-time and the delay-load imports of a PE32+ (x64) image apart, with its machine and bitness', async () => {
    const found = await imported({ imports: ['KERNEL32.dll', 'VCRUNTIME140.dll'], delayImports: ['comdlg32.dll'] });
    assert.deepEqual(found, { machine: 'x64', bits: 64, imports: ['KERNEL32.dll', 'VCRUNTIME140.dll'], delayImports: ['comdlg32.dll'] });
  });

  it('reads a PE32 (x86) image too, and an arm64 one', async () => {
    assert.deepEqual(await imported({ machine: 'x86', imports: ['msvcrt.dll'], delayImports: ['ole32.dll'] }), { machine: 'x86', bits: 32, imports: ['msvcrt.dll'], delayImports: ['ole32.dll'] });
    assert.equal((await imported({ machine: 'arm64' })).machine, 'arm64');
    assert.equal(await machineOf(bufferSource(peBytes({ machine: 'x86' }))), 'x86');
  });

  it('reads a delay import whose name field is a virtual address (no RVA bit), and none for an image with no import table', async () => {
    const built = buildPe({ machine: 'x86', delayImports: ['ole32.dll'] });
    const at = built.layout.delaysAt;
    built.bytes.writeUInt32LE(0, at); // attributes: bit 0 clear, the name is a virtual address (the image base of the stand-in is 0x400000)
    built.bytes.writeUInt32LE(0x400000 + built.bytes.readUInt32LE(at + 4), at + 4);
    assert.deepEqual((await importsOf(bufferSource(built.bytes))).delayImports, ['ole32.dll']);
    assert.deepEqual(await imported({}), { machine: 'x64', bits: 64, imports: [], delayImports: [] });
  });

  it('names a DLL once, whatever the case it is imported in', async () => {
    assert.deepEqual((await imported({ imports: ['a.dll', 'A.DLL', 'b.dll'] })).imports, ['a.dll', 'b.dll']);
  });

  describe('refuses what is not a PE image, or lies about itself, with a PeError and never a crash', () => {
    /** The message of the PeError that `importsOf` throws for `bytes` (a failed assertion when it throws anything else, or nothing). */
    const refusal = async (bytes) => {
      try {
        await importsOf(bufferSource(bytes));
      } catch (e) {
        assert.ok(e instanceof PeError, `not a PeError: ${e}`);
        return e.message;
      }
      return 'it was not refused';
    };
    const good = () => buildPe({ imports: ['kernel32.dll', 'vcruntime140.dll'], delayImports: ['ole32.dll'] });

    it('a file too short for a DOS header, and an empty one', async () => {
      assert.match(await refusal(Buffer.alloc(0)), /too short for a DOS header/);
      assert.match(await refusal(peBytes({}).subarray(0, 63)), /too short for a DOS header/);
    });

    it('a file that is not MZ, or has no PE signature, or points its PE header outside itself', async () => {
      const text = Buffer.from('this is a text file, not a program. '.repeat(4));
      assert.match(await refusal(text), /does not start with MZ/);
      const noSignature = good();
      noSignature.bytes.write('XX', noSignature.layout.peAt, 'latin1');
      assert.match(await refusal(noSignature.bytes), /no PE signature/);
      const far = good();
      far.bytes.writeUInt32LE(0x7fffff00, 0x3c);
      assert.match(await refusal(far.bytes), /outside a file/);
      const low = good();
      low.bytes.writeUInt32LE(8, 0x3c);
      assert.match(await refusal(low.bytes), /outside a file/);
    });

    it('truncated headers: cut inside the COFF header, the optional header, the section table', async () => {
      const { bytes, layout } = good();
      assert.match(await refusal(bytes.subarray(0, layout.peAt + 10)), /outside a file/);
      assert.match(await refusal(bytes.subarray(0, layout.optionalAt + 40)), /points outside the file/);
      assert.match(await refusal(bytes.subarray(0, layout.sectionHeaderAt + 10)), /points outside the file/);
    });

    it('an optional header of another magic, one that is too short, and a section count that cannot be true', async () => {
      const magic = good();
      magic.bytes.writeUInt16LE(0x107, magic.layout.optionalAt);
      assert.match(await refusal(magic.bytes), /neither PE32 nor PE32\+/);
      const short = good();
      short.bytes.writeUInt16LE(40, short.layout.peAt + 20);
      assert.match(await refusal(short.bytes), /optional header is too short/);
      const sections = good();
      sections.bytes.writeUInt16LE(5000, sections.layout.peAt + 6);
      assert.match(await refusal(sections.bytes), /5000 sections/);
      const directories = good();
      directories.bytes.writeUInt16LE(130, directories.layout.peAt + 20);
      assert.match(await refusal(directories.bytes), /does not hold the data directories/);
    });

    it('an import table that points outside the file, or into no section, or whose entries run off the end', async () => {
      const nowhere = good();
      nowhere.bytes.writeUInt32LE(0x900000, nowhere.layout.importDirectoryAt);
      assert.match(await refusal(nowhere.bytes), /is in no section/);
      const offEnd = good();
      offEnd.bytes.writeUInt32LE(offEnd.layout.rva(offEnd.bytes.length - 8), offEnd.layout.importDirectoryAt);
      assert.match(await refusal(offEnd.bytes), /points outside the file/);
      const delay = good();
      delay.bytes.writeUInt32LE(0x900000, delay.layout.delayDirectoryAt);
      assert.match(await refusal(delay.bytes), /is in no section/);
    });

    it('a section whose raw data lies about where it is', async () => {
      const lies = good();
      lies.bytes.writeUInt32LE(lies.bytes.length + 0x1000, lies.layout.sectionHeaderAt + 20);
      assert.match(await refusal(lies.bytes), /points outside the file/);
    });

    it('a name with no terminator (the file ends in the middle of it, or 260 bytes pass), an empty name, one with a control character', async () => {
      const endless = good();
      const from = endless.layout.nameAt('kernel32.dll');
      endless.bytes.fill(0x41, from);
      assert.match(await refusal(endless.bytes), /no terminator within 260 bytes/);
      const long = buildPe({ imports: ['x'.repeat(300)] });
      assert.match(await refusal(long.bytes), /no terminator within 260 bytes/);
      const empty = good();
      empty.bytes[empty.layout.nameAt('kernel32.dll')] = 0;
      assert.match(await refusal(empty.bytes), /is empty/);
      const control = good();
      control.bytes[control.layout.nameAt('kernel32.dll')] = 7;
      assert.match(await refusal(control.bytes), /control character/);
    });

    it('an entry that has fields but no name, and a table that never ends', async () => {
      const unnamed = good();
      unnamed.bytes.writeUInt32LE(0, unnamed.layout.importsAt + 12);
      unnamed.bytes.writeUInt32LE(1, unnamed.layout.importsAt + 4);
      assert.match(await refusal(unnamed.bytes), /entry of its import table has no name/);
      const many = Array.from({ length: 1100 }, (_, i) => `d${i}.dll`);
      assert.match(await refusal(buildPe({ imports: many }).bytes), /no terminator within 1024 entries/);
    });

    it('bufferSource never reads outside its buffer', async () => {
      const source = bufferSource(Buffer.alloc(10));
      await assert.rejects(source.read(5, 10), PeError);
      await assert.rejects(source.read(-1, 2), PeError);
      await assert.rejects(source.read(0, 5 * 1024 * 1024), PeError);
      assert.equal((await source.read(10, 0)).length, 0);
    });

    it('readHeaders says the sections it read', async () => {
      const headers = await readHeaders(bufferSource(good().bytes));
      assert.equal(headers.sections.length, 1);
      assert.equal(headers.bits, 64);
    });
  });

  describe('from a file', () => {
    let dir;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-test-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('reads with positional reads and closes the file; a file cut short is a PeError, not a crash', async () => {
      const file = path.join(dir, 'a.exe');
      writeFileSync(file, peBytes({ imports: ['kernel32.dll'] }));
      assert.deepEqual((await withFileSource(file, importsOf)).imports, ['kernel32.dll']);
      writeFileSync(file, peBytes({ imports: ['kernel32.dll'] }).subarray(0, 0x180));
      await assert.rejects(withFileSource(file, importsOf), PeError);
      writeFileSync(file, '');
      await assert.rejects(withFileSource(file, importsOf), PeError);
    });
  });
});

describe("Windows' own DLLs", () => {
  it("accepts the api-ms-win and ext-ms sets and the measured list, in any case, and nothing else", () => {
    for (const name of ['api-ms-win-crt-runtime-l1-1-0.dll', 'API-MS-WIN-CORE-FILE-L1-1-0.DLL', 'ext-ms-win-ntuser-window-l1-1-0.dll', 'KERNEL32.dll', 'Ws2_32.dll', 'winspool.drv', 'msvcrt.dll', 'bcryptprimitives.dll', 'DNSAPI.dll']) {
      assert.equal(isWindowsOwn(name), true, name);
    }
    for (const name of ['vcruntime140.dll', 'zlib1.dll', 'libpng16.dll', 'msvcr100.dll', 'ucrtbase.dll', 'kernel32.exe', '']) assert.equal(isWindowsOwn(name), false, name);
    assert.equal(WINDOWS_OWN.size, 35, 'the 35 names measured on a fresh Windows 11');
  });

  it("never takes a name of Microsoft's redistributable families as Windows' own, whatever the list says", () => {
    const names = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'vcomp140.dll', 'concrt140.dll', 'vccorlib140.dll', 'mfc140u.dll', 'atl140.dll', 'MSVCP140.DLL'];
    try {
      for (const name of names) WINDOWS_OWN.add(name.toLowerCase());
      for (const name of names) assert.equal(isWindowsOwn(name), false, name);
    } finally {
      for (const name of names) WINDOWS_OWN.delete(name.toLowerCase());
    }
    assert.equal(WINDOWS_OWN.size, 35);
  });
});

describe('the guard: what a program needs', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-needs-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name, options) => {
    writeFileSync(path.join(dir, name), peBytes(options));
    return path.join(dir, name);
  };

  it("passes a program that imports only Windows' own DLLs (any case)", async () => {
    const result = await programNeeds(put('a.exe', { imports: ['KERNEL32.dll', 'api-ms-win-crt-heap-l1-1-0.dll', 'WS2_32.dll'] }));
    assert.deepEqual(result.unmet, []);
    assert.equal(meets(result), true);
    assert.equal(result.read, 1);
  });

  it('names a load-time import that is neither beside it nor Windows\' own, once, with who imports it', async () => {
    const result = await programNeeds(put('a.exe', { imports: ['kernel32.dll', 'VCRUNTIME140.dll', 'msvcp140.dll'] }));
    assert.deepEqual(result.unmet, [{ dll: 'msvcp140.dll', neededBy: ['a.exe'] }, { dll: 'VCRUNTIME140.dll', neededBy: ['a.exe'] }]);
    assert.equal(meets(result), false);
    assert.match(describeNeeds(result), /^a\.exe needs msvcp140\.dll, VCRUNTIME140\.dll, which are neither beside it nor among Windows' own DLLs: it would start only on a PC that happens to have them$/);
    assert.match(describeNeeds(result, 'hugin/enfuse'), /^hugin\/enfuse needs /);
  });

  it('a DLL beside the program (any case of its name) meets the import, and is read in turn: what it needs counts too', async () => {
    put('b.dll', { imports: ['kernel32.dll', 'msvcp140.dll', 'vcomp140.dll'] });
    const result = await programNeeds(put('a.exe', { imports: ['B.DLL'] }));
    assert.deepEqual(result.unmet.map((u) => [u.dll, u.neededBy]), [['msvcp140.dll', ['b.dll']], ['vcomp140.dll', ['b.dll']]]);
    assert.equal(result.read, 2);
    put('msvcp140.dll', { imports: ['kernel32.dll'] });
    put('vcomp140.dll', { imports: [] });
    const now = await programNeeds(path.join(dir, 'a.exe'));
    assert.deepEqual(now.unmet, []);
    assert.equal(now.read, 4);
  });

  it('two DLLs that import each other end the walk, each read once', async () => {
    put('x.dll', { imports: ['y.dll', 'kernel32.dll'] });
    put('y.dll', { imports: ['x.dll', 'a.exe', 'kernel32.dll'] });
    const result = await programNeeds(put('a.exe', { imports: ['x.dll'] }));
    assert.deepEqual(result.unmet, []);
    assert.equal(result.read, 3);
  });

  it('a delay-load import that is nowhere is reported apart: it is not a load failure', async () => {
    const result = await programNeeds(put('a.exe', { imports: ['kernel32.dll'], delayImports: ['vcruntime140_1.dll', 'ole32.dll'] }));
    assert.deepEqual(result.unmet, []);
    assert.deepEqual(result.delayed, ['vcruntime140_1.dll']);
    assert.equal(meets(result), true);
  });

  describe('a native addon (.node file): the host program it is loaded into is not a DLL it lacks', () => {
    it("a DELAYED import of node.exe is the host and is no note, for a .node file only; any other missing delayed DLL is still said", async () => {
      const addon = put('addon.node', { imports: ['kernel32.dll'], delayImports: ['node.exe', 'Node.EXE', 'vcruntime140_1.dll'] });
      const found = await addonNeeds(addon);
      assert.deepEqual(found.unmet, []);
      assert.deepEqual(found.delayed, ['vcruntime140_1.dll']);
      const asProgram = put('addon.exe', { imports: ['kernel32.dll'], delayImports: ['node.exe'] });
      assert.deepEqual((await addonNeeds(asProgram)).delayed, ['node.exe'], 'a program that is not a .node file keeps the note');
    });

    it('a LOAD-time import of node.exe is still unmet: only the delayed one is the host', async () => {
      const found = await addonNeeds(put('loud.node', { imports: ['kernel32.dll', 'node.exe'] }));
      assert.deepEqual(found.unmet.map((u) => u.dll), ['node.exe']);
    });
  });

  it('a folder or a file that is no PE is not a DLL that meets the need: the first is unmet, the second unreadable and said', async () => {
    mkdirSync(path.join(dir, 'msvcp140.dll'));
    writeFileSync(path.join(dir, 'broken.dll'), 'MZ, but not really');
    const result = await programNeeds(put('a.exe', { imports: ['msvcp140.dll', 'broken.dll'] }));
    assert.deepEqual(result.unmet.map((u) => u.dll), ['msvcp140.dll']);
    assert.equal(result.unreadable.length, 1);
    assert.equal(result.unreadable[0].file, 'broken.dll');
    assert.match(result.unreadable[0].reason, /too short for a DOS header/);
    assert.equal(meets(result), false);
    assert.match(describeNeeds(result), /broken\.dll cannot be read as a Windows program \(.*too short/);
  });

  it('a program that is not a PE, or is not there, is unreadable and says so', async () => {
    writeFileSync(path.join(dir, 'text.exe'), 'GAMMA');
    const garbled = await programNeeds(path.join(dir, 'text.exe'));
    assert.equal(garbled.unreadable[0].file, 'text.exe');
    assert.equal(meets(garbled), false);
    const missing = await programNeeds(path.join(dir, 'gone.exe'));
    assert.match(missing.unreadable[0].reason, /cannot be read \(ENOENT\)/);
  });

  it('toolNeeds checks each program of provides and alsoChecks that is found in the folder or its bin, and names the failing ones', async () => {
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(path.join(dir, 'bin', 'one.exe'), peBytes({ imports: ['kernel32.dll'] }));
    writeFileSync(path.join(dir, 'bin', 'two.exe'), peBytes({ imports: ['vcruntime140.dll'] }));
    writeFileSync(path.join(dir, 'three.exe'), peBytes({ imports: ['msvcp140.dll'] }));
    const tool = { provides: ['one', 'two'], alsoChecks: ['three', 'absent'] };
    assert.equal(programFile(dir, 'one'), path.join(dir, 'bin', 'one.exe'));
    assert.equal(programFile(dir, 'three'), path.join(dir, 'three.exe'));
    assert.equal(programFile(dir, 'absent'), undefined);
    const { failing, waived, delayed } = await toolNeeds(dir, tool);
    assert.deepEqual(waived, []);
    assert.deepEqual(delayed, []);
    assert.deepEqual(failing.map((f) => f.name), ['two', 'three']);
    assert.match(toolNeedsMessage('gamma', failing), /^gamma\/two needs vcruntime140\.dll, which is neither beside it nor among Windows' own DLLs: it would start only on a PC that happens to have it; gamma\/three needs msvcp140\.dll/);
  });
});

describe('what the caller waives (the fetch\'s own step for a borrowed file) is its choice alone, and nothing else is ever accepted', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-waive-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('moves a waived DLL (any case) from failing to waived, keeps any other unmet one failing, and a manifest field of any name changes nothing', async () => {
    writeFileSync(path.join(dir, 'one.exe'), peBytes({ imports: ['kernel32.dll', 'VCRUNTIME140.dll'] }));
    writeFileSync(path.join(dir, 'two.exe'), peBytes({ imports: ['VCRUNTIME140.dll', 'msvcp140.dll'] }));
    const tool = { provides: ['one', 'two'], knownNeeds: { files: ['vcruntime140.dll', 'msvcp140.dll'], note: 'ignored: no such field exists' } };
    const strict = await toolNeeds(dir, tool);
    assert.deepEqual(strict.failing.map((f) => f.name), ['one', 'two'], 'strict by default, whatever the entry says');
    const { failing, waived } = await toolNeeds(dir, tool, undefined, { waive: ['vcruntime140.dll'] });
    assert.deepEqual(waived, [{ name: 'one', dlls: ['VCRUNTIME140.dll'] }, { name: 'two', dlls: ['VCRUNTIME140.dll'] }]);
    assert.deepEqual(failing.map((f) => [f.name, f.result.unmet.map((u) => u.dll)]), [['two', ['msvcp140.dll']]]);
  });
});

describe('the command over a tools folder already in place', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-folder-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const entry = (provides, own = {}) => ({ kind: 'zip', provides, ...own });
  const manifest = {
    schema: 1,
    platforms: {
      'win32-x64': {
        tools: { fine: entry(['fine']), hugin: entry(['enfuse', 'align'], { kind: 'msi-admin', alsoChecks: ['nona'] }), absent: entry(['absent']), pip: entry(['pip'], { kind: 'pip-venv' }) },
        node: entry(['node']),
      },
    },
  };
  const lay = (relative, options, marker = true) => {
    const file = path.join(dir, ...relative.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, peBytes(options));
    if (marker) writeFileSync(path.join(dir, relative.split('/')[0], MARKER), '{}');
  };
  const run = async (argv, over = {}) => {
    const out = [];
    const err = [];
    const code = await main(argv, { log: (l) => out.push(l), err: (l) => err.push(l), platform: 'win32', arch: 'x64', manifest, ...over });
    return { code, out, err };
  };

  it('prints one line per tool (ok, NEEDS, not in place), covers Node, skips a pip tool, and exits 1 when one tool fails', async () => {
    lay('fine/fine.exe', { imports: ['kernel32.dll'] });
    lay('hugin/bin/enfuse.exe', { imports: ['kernel32.dll', 'vcruntime140.dll'] });
    lay('hugin/bin/align.exe', { imports: ['msvcp140.dll', 'vcruntime140.dll'] });
    lay('hugin/bin/nona.exe', { imports: ['kernel32.dll'] }, false);
    lay('node/node.exe', { imports: ['advapi32.dll'] });
    const { code, out, err } = await run([`--dir=${dir}`]);
    assert.equal(code, 1, out.join('\n'));
    assert.ok(out.some((l) => /^ok +fine: fine meet their imports$/.test(l)), out.join('\n'));
    assert.ok(out.some((l) => /^ok +node: node meet their imports$/.test(l)), out.join('\n'));
    assert.ok(out.some((l) => /^NEEDS +hugin\/enfuse needs vcruntime140\.dll, which is neither/.test(l)), out.join('\n'));
    assert.ok(out.some((l) => /^NEEDS +hugin\/align needs msvcp140\.dll, vcruntime140\.dll, which are neither/.test(l)), out.join('\n'));
    assert.ok(out.some((l) => /^not in place +absent: /.test(l)), out.join('\n'));
    assert.ok(!out.some((l) => /pip/.test(l)), 'a pip environment holds launchers, not programs of its own');
    assert.match(err.join('\n'), /1 of 3 tools hold a program that would start only on a PC that happens to have the DLLs named above\.\nhugin: delete the folder of hugin under the tools folder, then run corepack pnpm tools:fetch --only=hugin/);
  });

  it('exits 0 when every program found meets its imports', async () => {
    lay('fine/fine.exe', { imports: ['kernel32.dll'] });
    const { code, out, err } = await run([`--dir=${dir}`]);
    assert.equal(code, 0);
    assert.equal(err.length, 0);
    assert.match(out.at(-1), /tools:pe-needs: 1 tools in .* meet their imports/);
  });

  it('is not a Windows check elsewhere, says so when there is no folder, and refuses an unknown or empty option', async () => {
    assert.equal((await run([`--dir=${dir}`], { platform: 'linux' })).code, 0);
    const none = await run([`--dir=${path.join(dir, 'nowhere')}`]);
    assert.equal(none.code, 0);
    assert.match(none.out[0], /no tools folder .*nothing to check/);
    const bad = await run(['--dir=']);
    assert.equal(bad.code, 2);
    assert.match(bad.err[0], /unknown or incomplete option --dir=/);
    assert.equal((await run(['--all'])).code, 2);
  });

  it('checkToolsFolder takes its check as a seam', async () => {
    lay('fine/fine.exe', { imports: ['kernel32.dll'] });
    const seen = [];
    const { checked } = await checkToolsFolder(dir, manifest, 'win32-x64', async (file) => {
      seen.push(path.basename(file));
      return { program: file, unmet: [], unreadable: [], delayed: [], read: 1 };
    });
    assert.deepEqual(seen, ['fine.exe']);
    assert.equal(checked, 1);
  });
});

describe('a walk is bounded (review 1, S1): distinct names, files read, and the time they take', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-bound-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name, options) => writeFileSync(path.join(dir, name), peBytes(options));
  const missing = (prefix, count) => Array.from({ length: count }, (_, j) => `${prefix}${j}.dll`);

  // No assertion on seconds anywhere in this group: what keeps a walk from being quadratic or endless is the cap (4,096 distinct names, 1,024 files), and that is what is
  // asserted (the refusal, the number of names kept, the number of files read). A machine that is busy or slow (the Windows agent has two cores) takes several times as long
  // to build the files and read them, and a bound in seconds fails there for nothing; the runner's own generous timeout is the only guard against a walk that never ends.
  it('20,000 distinct missing names end in a refusal at 4,096 and say so', { timeout: 120_000 }, async () => {
    const holders = Array.from({ length: 20 }, (_, i) => `h${i}.dll`);
    holders.forEach((name, i) => put(name, { imports: missing(`m${i}x`, 1000) }));
    put('a.exe', { imports: holders });
    const result = await programNeeds(path.join(dir, 'a.exe'));
    assert.equal(meets(result), false);
    assert.ok(result.unmet.length <= 4096, `${result.unmet.length} names kept`);
    assert.equal(result.read, 6, 'the program and five holders: the walk stopped when the fifth took the count past 4,096, it did not read the other fifteen');
    assert.equal(result.unreadable.length, 1);
    assert.match(result.unreadable[0].reason, /needs more than 4096 distinct DLL names that are neither beside it nor Windows' own: refused/);
  });

  it('names the first spelling of a name that several files import in other cases, once', async () => {
    put('x.dll', { imports: ['Zlib1.dll'] });
    put('y.dll', { imports: ['ZLIB1.DLL'] });
    put('a.exe', { imports: ['x.dll', 'y.dll'] });
    const result = await programNeeds(path.join(dir, 'a.exe'));
    assert.deepEqual(result.unmet, [{ dll: 'Zlib1.dll', neededBy: ['x.dll', 'y.dll'] }]);
  });

  it('a chain of more than 1,024 DLLs is refused after 1,024 files, with the number said', { timeout: 120_000 }, async () => {
    for (let i = 0; i < 1100; i += 1) put(`c${i}.dll`, { imports: [`c${i + 1}.dll`] });
    put('a.exe', { imports: ['c0.dll'] });
    const result = await programNeeds(path.join(dir, 'a.exe'));
    assert.equal(meets(result), false);
    assert.equal(result.read, 1024);
    assert.match(result.unreadable.at(-1).reason, /would read more than 1024 files: refused/);
  });

  it('delayed names are kept under the same cap', { timeout: 120_000 }, async () => {
    const holders = Array.from({ length: 6 }, (_, i) => `h${i}.dll`);
    holders.forEach((name, i) => put(name, { delayImports: missing(`d${i}x`, 1000) }));
    put('a.exe', { imports: holders });
    const result = await programNeeds(path.join(dir, 'a.exe'));
    assert.match(result.unreadable[0].reason, /more than 4096 distinct DLL names/);
  });
});

describe('what a person is shown (review 1: M2, S4, S6, M7)', () => {
  it('refuses an import name with a C1 control character (0x80 to 0x9f), as it refuses a C0 one', async () => {
    const built = buildPe({ imports: ['kernel32.dll'] });
    built.bytes[built.layout.nameAt('kernel32.dll')] = 0x85;
    await assert.rejects(importsOf(bufferSource(built.bytes)), (e) => e instanceof PeError && /control character/.test(e.message));
  });

  it('shows a file name from a folder with its control characters made spaces', () => {
    const result = { program: 'a.exe', unmet: [], delayed: [], read: 1, unreadable: [{ file: 'bad\u0085name\u001b[31m.dll', reason: 'x' }] };
    const text = describeNeeds(result, 'tool/a');
    // eslint-disable-next-line no-control-regex -- the test looks for exactly the control characters the sentence must not carry
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(text), JSON.stringify(text));
    assert.match(text, /bad name \[31m\.dll cannot be read/);
  });

  it('a program that is a link is not a program of the folder (judged with lstat, never followed)', () => {
    const fake = (kind) => () => ({ isFile: () => kind === 'file', isSymbolicLink: () => kind === 'link' });
    assert.equal(programFile('C:/t', 'x', fake('file')), path.join('C:/t', 'x.exe'));
    assert.equal(programFile('C:/t', 'x', fake('link')), undefined);
    const gone = () => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    };
    assert.equal(programFile('C:/t', 'x', gone), undefined);
  });

  it('prints, per program that has any, one line for its delay-loaded DLLs that says it is not a failure, and exits 0 when that is all', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-delay-'));
    try {
      mkdirSync(path.join(dir, 'fine'));
      writeFileSync(path.join(dir, 'fine', 'fine.exe'), peBytes({ imports: ['kernel32.dll'], delayImports: ['vcruntime140_1.dll', 'ole32.dll'] }));
      writeFileSync(path.join(dir, 'fine', MARKER), '{}');
      const manifest = { schema: 1, platforms: { 'win32-x64': { tools: { fine: { kind: 'zip', provides: ['fine'] } } } } };
      const out = [];
      const code = await main([`--dir=${dir}`], { log: (l) => out.push(l), err: (l) => out.push(l), platform: 'win32', arch: 'x64', manifest });
      assert.equal(code, 0, out.join('\n'));
      assert.ok(out.some((l) => /^note +fine\/fine delay-loads vcruntime140_1\.dll, which is neither beside it nor among Windows' own DLLs \(not a failure: it starts without it and fails only when it calls into it\)$/.test(l)), out.join('\n'));
      assert.ok(out.some((l) => /^ok +fine: /.test(l)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks a tool folder that exists with no marker (it may be the very one that does not start); only a folder that is not there is "not in place"', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-nomarker-'));
    try {
      mkdirSync(path.join(dir, 'bare'));
      writeFileSync(path.join(dir, 'bare', 'bare.exe'), peBytes({ imports: ['vcruntime140.dll'] }));
      const manifest = { schema: 1, platforms: { 'win32-x64': { tools: { bare: { kind: 'zip', provides: ['bare'] }, gone: { kind: 'zip', provides: ['gone'] } } } } };
      const { lines, failed } = await checkToolsFolder(dir, manifest, 'win32-x64');
      assert.equal(failed, 1);
      assert.ok(lines.some((l) => /^NEEDS +bare\/bare needs vcruntime140\.dll/.test(l)), lines.join('\n'));
      assert.ok(lines.some((l) => /^not in place +gone: there is no folder /.test(l)), lines.join('\n'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what to run for a tool that fails (fixOf, failedTools, only)', () => {
  it('names the one command: delete-and-fetch for a tool of its own, a plain fetch for one that borrows a runtime file', () => {
    assert.equal(fixOf('hugin', { kind: 'msi-admin' }), 'hugin: delete the folder of hugin under the tools folder, then run corepack pnpm tools:fetch --only=hugin');
    assert.equal(fixOf('dnglab', { kind: 'zip', runtime: { fromTool: 'hugin' } }), 'dnglab: run corepack pnpm tools:fetch (its last pass copies the runtime file from hugin once hugin is in place)');
  });

  it('checkToolsFolder says which tools failed and can be limited to the tools a build placed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-pe-only-'));
    try {
      for (const name of ['a', 'b', 'c']) {
        mkdirSync(path.join(dir, name));
        writeFileSync(path.join(dir, name, `${name}.exe`), peBytes({ imports: name === 'a' ? ['vcruntime140.dll'] : ['kernel32.dll'] }));
      }
      const tool = (name) => ({ kind: 'zip', provides: [name] });
      const manifest = { schema: 1, platforms: { 'win32-x64': { tools: { a: tool('a'), b: tool('b'), c: tool('c') } } } };
      const all = await checkToolsFolder(dir, manifest, 'win32-x64');
      assert.deepEqual(all.failedTools.map((f) => f.name), ['a']);
      assert.equal(all.checked, 3);
      const some = await checkToolsFolder(dir, manifest, 'win32-x64', undefined, { only: ['b', 'c'] });
      assert.equal(some.checked, 2);
      assert.deepEqual(some.failedTools, []);
      assert.ok(!some.lines.some((l) => /\ba\b/.test(l)), some.lines.join('\n'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the repository wiring', () => {
  const scripts = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  it('has the command, as a script that is not part of any other', () => {
    assert.equal(scripts['tools:pe-needs'], 'node scripts/pe-needs.mjs');
  });

  it('is run by preflight:lane:native, on the real file, before it asks the tools', () => {
    const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-lane-native.mjs'), 'utf8');
    assert.match(text, /checkNeeds: \(\) => runHere\(process\.execPath, \[path\.join\(ROOT, 'scripts', 'pe-needs\.mjs'\)\]\)/);
    assert.ok(text.indexOf('await deps.checkNeeds()') < text.indexOf('await deps.checkTools()'));
  });

  it('is not part of tools:fetch, build or test: the fetch calls the guard itself, and no other script runs the command', () => {
    for (const [name, line] of Object.entries(scripts)) assert.ok(name === 'tools:pe-needs' || !line.includes('pe-needs'), `${name} runs the guard`);
  });
});
