// Tests for scripts/pe-imports.mjs: the PE import reader the Windows stage's base check (host side) and the start check's DLL walk (inside the container) share.
// The files are built by hand (scripts/pe-fixture.mjs), so nothing here needs Windows or a real program. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { isApiSet, neededDlls, peImports, peImportsSource } from './pe-imports.mjs';
import { fakePe } from './pe-fixture.mjs';

const temp = mkdtempSync(path.join(os.tmpdir(), 'aim-pe-'));
after(() => rmSync(temp, { recursive: true, force: true }));
let counter = 0;
/** A folder of files `{ name: Buffer }`; returns the folder. */
function folder(files) {
  const dir = path.join(temp, `case-${(counter += 1)}`);
  mkdirSync(dir);
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(dir, name), bytes);
  return dir;
}

describe('peImports', () => {
  it('reads the static and the delay-load names, lower-cased, and nothing from a file that is not a PE', () => {
    assert.deepEqual(peImports(fakePe({ imports: ['KERNEL32.dll', 'Gdi32.DLL'], delay: ['Late.dll'] })), { s: ['kernel32.dll', 'gdi32.dll'], d: ['late.dll'] });
    assert.deepEqual(peImports(fakePe()), { s: [], d: [] });
    assert.deepEqual(peImports(Buffer.from('MZ not a program')), { s: [], d: [] });
    assert.deepEqual(peImports(Buffer.alloc(0)), { s: [], d: [] });
  });

  it('ends on a cut or damaged file: a name that runs to the end of the file, a table that points outside it, a header cut short', () => {
    const whole = fakePe({ imports: ['kernel32.dll'] });
    const nameAt = whole.indexOf('kernel32.dll');
    const noEnd = Buffer.from(whole.subarray(0, nameAt + 'kernel32.dll'.length));
    assert.equal(peImports(noEnd).s.length, 1, 'the name that has no terminating zero byte is read up to the end of the file');
    assert.deepEqual(peImports(whole.subarray(0, 100)), { s: [], d: [] });
    const outside = Buffer.from(whole);
    outside.writeUInt32LE(0x7fffffff, 88 + 112 + 8);
    assert.deepEqual(peImports(outside), { s: [], d: [] });
    const longName = fakePe({ imports: ['x'.repeat(300)] });
    assert.equal(peImports(longName).s[0].length, 260, 'a name is cut at 260 characters');
  });

  it('its source goes into a one-line script that travels as one argument: no double quote, no backslash, no comment, no line break', () => {
    const source = peImportsSource();
    assert.ok(!source.includes('"') && !source.includes('\\') && !source.includes('//') && !source.includes('\n'));
    const run = spawnSync(process.execPath, ['-e', `const peImports=${source};console.log(JSON.stringify(peImports(Buffer.from('${fakePe({ imports: ['a.dll'] }).toString('hex')}','hex'))))`], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(run.stdout), { s: ['a.dll'], d: [] }, 'run the way the start check runs it: node -e');
  });

  it('a header cut at the last bytes the reader needs (right after the PE signature and the machine field) gives nothing and does not throw', () => {
    const whole = fakePe({ imports: ['kernel32.dll'] });
    const pe = whole.readUInt32LE(60);
    for (const length of [pe + 4, pe + 24, pe + 25, pe + 26, pe + 27, 63, 64, 65]) {
      assert.doesNotThrow(() => peImports(whole.subarray(0, length)), `a file cut at ${length}`);
    }
    assert.deepEqual(peImports(whole.subarray(0, pe + 24)), { s: [], d: [] });
    assert.deepEqual(peImports(whole.subarray(0, pe + 25)), { s: [], d: [] });
  });
});

describe('neededDlls', () => {
  it('lists the names no file beside the program provides, reading on through the DLLs that are beside it; api-ms names are only counted', () => {
    const dir = folder({
      'tool.exe': fakePe({ imports: ['kernel32.dll', 'shipped.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'ext-ms-win-x-l1-1-0.dll'] }),
      'shipped.dll': fakePe({ imports: ['gdi32.dll', 'SHIPPED2.dll'] }),
      'shipped2.dll': fakePe({ imports: ['opengl32.dll', 'shipped.dll'] }),
    });
    const { needed, wanted, apiSets } = neededDlls({ programs: [path.join(dir, 'tool.exe')] });
    assert.deepEqual([...needed.keys()].sort(), ['gdi32.dll', 'kernel32.dll', 'opengl32.dll']);
    assert.deepEqual(needed.get('gdi32.dll'), ['tool.exe']);
    assert.equal(wanted.size, 0);
    assert.equal(apiSets, 2);
  });

  it('a name only a delay-load table holds is wanted, not needed; a name that is also imported statically is needed only', () => {
    const dir = folder({
      'tool.exe': fakePe({ imports: ['kernel32.dll', 'shipped.dll'], delay: ['late.dll', 'both.dll'] }),
      'shipped.dll': fakePe({ imports: ['both.dll'] }),
    });
    const { needed, wanted } = neededDlls({ programs: [path.join(dir, 'tool.exe')] });
    assert.deepEqual([...needed.keys()].sort(), ['both.dll', 'kernel32.dll']);
    assert.deepEqual([...wanted.keys()], ['late.dll']);
  });

  it('collects the programs that need a name, once each, across programs in different folders', () => {
    const a = folder({ 'a.exe': fakePe({ imports: ['user32.dll', 'gdi32.dll'] }) });
    const b = folder({ 'b.exe': fakePe({ imports: ['user32.dll'] }) });
    const { needed } = neededDlls({ programs: [path.join(a, 'a.exe'), path.join(b, 'b.exe')] });
    assert.deepEqual(needed.get('user32.dll'), ['a.exe', 'b.exe']);
    assert.deepEqual(needed.get('gdi32.dll'), ['a.exe']);
  });

  it('recognises the loader\'s virtual names', () => {
    assert.equal(isApiSet('api-ms-win-core-file-l1-1-0.dll'), true);
    assert.equal(isApiSet('ext-ms-win-ntuser-window-l1-1-0.dll'), true);
    assert.equal(isApiSet('kernel32.dll'), false);
  });
});
