// Tests for scripts/build-win-helper.mjs: the argument building and the no-op off Windows through an injected runner (every
// platform), and one real compile with the in-box C# compiler (Windows only). Run with
// `node --test scripts/build-win-helper.test.mjs` (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DEFAULT_OUT, build, cscArgs, cscPathOf, sourcesIn } from './build-win-helper.mjs';

const SCRIPT = path.join(import.meta.dirname, 'build-win-helper.mjs');

let dir;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-build-helper-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('cscPathOf', () => {
  it('is the 64-bit .NET Framework compiler under WINDIR, else SystemRoot, else C:\\Windows', () => {
    const tail = 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
    assert.equal(cscPathOf({ WINDIR: 'D:\\Win', SystemRoot: 'E:\\Other' }), `D:\\Win\\${tail}`);
    assert.equal(cscPathOf({ SystemRoot: 'E:\\Other' }), `E:\\Other\\${tail}`);
    assert.equal(cscPathOf({}), `C:\\Windows\\${tail}`);
  });
});

describe('sourcesIn', () => {
  it('lists the .cs files of the folder itself, sorted, as absolute paths', () => {
    const list = sourcesIn('/src/win-helper', () => ['Program.cs', 'bin', 'Job.cs', 'notes.md', 'Json.cs']);
    assert.deepEqual(list, ['Job.cs', 'Json.cs', 'Program.cs'].map((f) => path.resolve('/src/win-helper', f)));
  });
});

describe('cscArgs', () => {
  it('compiles a 64-bit optimised console exe as C# 5 with the given output and sources', () => {
    assert.deepEqual(cscArgs({ out: 'C:\\x\\aim-helper.exe', sources: ['C:\\s\\A.cs', 'C:\\s\\B.cs'] }), [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/langversion:5',
      '/warn:4',
      '/out:C:\\x\\aim-helper.exe',
      'C:\\s\\A.cs',
      'C:\\s\\B.cs',
    ]);
  });
});

/** A recording runner and the other seams `build` takes; `exists` answers for the compiler. */
function seams(over = {}) {
  const calls = [];
  const lines = [];
  return {
    calls,
    lines,
    deps: {
      env: { WINDIR: 'C:\\Windows' },
      sourceDir: '/src/win-helper',
      readdir: () => ['Program.cs', 'Json.cs'],
      exists: () => true,
      mkdir: (folder) => calls.push(['mkdir', folder]),
      run: async (file, args) => {
        calls.push(['run', file, args]);
        return { code: 0, output: '' };
      },
      log: (line) => lines.push(line),
      ...over,
    },
  };
}

describe('build', () => {
  it('off Windows prints one line and runs nothing', async () => {
    for (const platform of ['linux', 'darwin']) {
      const { deps, calls, lines } = seams();
      const result = await build({ ...deps, platform, out: 'out/aim-helper.exe' });
      assert.deepEqual(result, { built: false });
      assert.deepEqual(calls, []);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /Windows only|only on Windows/i);
    }
  });

  it('on Windows makes the output folder and starts the compiler by its absolute path with an argument array', async () => {
    const { deps, calls } = seams();
    const out = path.resolve('somewhere', 'aim-helper.exe');
    const result = await build({ ...deps, platform: 'win32', out });
    assert.deepEqual(result, { built: true, out });
    assert.deepEqual(calls[0], ['mkdir', path.dirname(out)]);
    const [, file, args] = calls[1];
    assert.equal(file, 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
    assert.deepEqual(args, cscArgs({ out, sources: sourcesIn('/src/win-helper', () => ['Program.cs', 'Json.cs']) }));
  });

  it('fails with the compiler output on a compile error', async () => {
    const { deps } = seams({ run: async () => ({ code: 1, output: 'Program.cs(3,1): error CS1002: ; expected' }) });
    await assert.rejects(build({ ...deps, platform: 'win32', out: 'x.exe' }), /CS1002: ; expected/);
  });

  it('fails clearly when the compiler is not there', async () => {
    const { deps, calls } = seams({ exists: () => false });
    await assert.rejects(build({ ...deps, platform: 'win32', out: 'x.exe' }), /csc\.exe.*not found|not found.*csc\.exe/is);
    assert.deepEqual(calls, []);
  });

  it('fails when the folder holds no source', async () => {
    const { deps } = seams({ readdir: () => ['readme.md'] });
    await assert.rejects(build({ ...deps, platform: 'win32', out: 'x.exe' }), /no \.cs/i);
  });
});

describe('the command line', () => {
  it('names a default output under tools/win-helper/bin', () => {
    assert.equal(path.relative(path.join(import.meta.dirname, '..'), DEFAULT_OUT), path.join('tools', 'win-helper', 'bin', 'aim-helper.exe'));
  });

  it('off Windows prints one line and exits 0', { skip: process.platform === 'win32' && 'POSIX only: the no-op is for systems that are not Windows' }, () => {
    const result = spawnSync(process.execPath, [SCRIPT, `--out=${path.join(dir, 'h.exe')}`], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.equal(existsSync(path.join(dir, 'h.exe')), false);
  });
});

describe('a real compile', { skip: process.platform !== 'win32' && 'Windows only: needs the C# compiler of Windows' }, () => {
  const csc = cscPathOf(process.env);

  it('builds aim-helper.exe with --out and the exe answers hello', { skip: !existsSync(csc) && `no compiler at ${csc}`, timeout: 60_000 }, () => {
    const out = path.join(dir, 'nested', 'aim-helper.exe');
    execFileSync(process.execPath, [SCRIPT, `--out=${out}`], { encoding: 'utf8' });
    assert.ok(existsSync(out));
    const answer = execFileSync(out, [], { input: '{"id":1,"cmd":"hello"}\n', encoding: 'utf8' });
    const reply = JSON.parse(answer.trim());
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.commands, ['hello', 'job.adopt', 'job.release', 'volume.eject', 'volume.info', 'wpd.cancel', 'wpd.copy', 'wpd.files', 'wpd.list']);
  });

  it('exits non-zero with the compiler output when a source does not compile', { skip: !existsSync(csc) && `no compiler at ${csc}`, timeout: 60_000 }, async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const broken = path.join(dir, 'broken');
    await mkdir(broken);
    await writeFile(path.join(broken, 'Broken.cs'), 'class Broken { void M() { int x = ; } }\n');
    const result = await build({
      platform: 'win32',
      env: process.env,
      sourceDir: broken,
      out: path.join(dir, 'broken.exe'),
      log: () => {},
    }).catch((e) => e);
    assert.ok(result instanceof Error);
    assert.match(result.message, /error CS/);
  });
});
