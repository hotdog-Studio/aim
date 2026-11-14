// Pins what Dockerfile.windows must keep (the Windows image, built by scripts/ci-images.mjs on an engine that has no BuildKit) and the one thing the
// Linux Dockerfile gained for the arm64 build. The Dockerfiles are text, so these read them; the PowerShell of the RUN steps is parsed (not run)
// by hand with [System.Management.Automation.Language.Parser]::ParseInput when the file changes, as the task's verify step says.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8');
const windows = read('Dockerfile.windows');
/** The instructions with comment lines dropped and backtick continuations joined, one string each. */
const instructions = windows
  .split('\n')
  .filter((line) => !line.startsWith('#'))
  .join('\n')
  .replaceAll('`\n', '')
  .split('\n')
  .map((l) => l.trim())
  .filter(Boolean);
const of = (word) => instructions.filter((l) => l.startsWith(`${word} `));

describe('Dockerfile.windows', () => {
  it('declares the backtick as its escape character first (Windows paths use the backslash)', () => {
    assert.equal(windows.split('\n')[0], '# escape=`');
  });

  it('is built on Server Core ltsc2025, which the Windows agent runs under Hyper-V (the engine takes ltsc2025 or older)', () => {
    assert.deepEqual(of('FROM'), ['FROM mcr.microsoft.com/windows/servercore:ltsc2025']);
    assert.ok(!/nanoserver/i.test(instructions.join('\n')), 'aim-helper.exe is a .NET Framework program, which Nano Server cannot run');
  });

  it('uses classic-builder syntax only', () => {
    assert.ok(!/^#\s*syntax\s*=/m.test(windows));
    assert.ok(!instructions.some((l) => /^(RUN|COPY|ADD)\s+--/.test(l)), 'no RUN --mount, no COPY --chmod');
    assert.ok(!instructions.some((l) => /^FROM\s+--/.test(l)), 'no FROM --platform');
    assert.equal(of('FROM').length, 1, 'one stage');
  });

  it('takes Node from the official zip, pinned by version and SHA-256, verified in the build, never from an installer', () => {
    const run = of('RUN').join('\n');
    assert.match(windows, /^ARG NODE_VERSION=24\.\d+\.\d+$/m);
    assert.match(windows, /^ARG NODE_SHA256_X64=[0-9a-f]{64}$/m);
    assert.match(run, /https:\/\/nodejs\.org\/dist\/v\{0\}\/node-v\{0\}-win-x64\.zip/);
    assert.match(run, /Get-FileHash -Algorithm SHA256/);
    assert.match(run, /if \(\$actual -ne \$env:NODE_SHA256_X64\) \{ throw/);
    assert.ok(run.indexOf('Get-FileHash') < run.indexOf('Expand-Archive'), 'the hash is checked before the archive is unpacked');
    assert.ok(!/msiexec|\.msi|Start-Process|\.exe\s+\/(?:s|quiet)/i.test(run.replace('node.exe', '')), 'no installer is run');
  });

  it('runs its RUN steps in Windows PowerShell with errors fatal, by the full path', () => {
    assert.match(of('SHELL')[0], /^SHELL \["C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1\.0\\\\powershell\.exe", "-NoLogo", "-NoProfile", "-Command", "\$ErrorActionPreference = 'Stop'; /);
  });

  it('copies the build folder and starts it with the native start, on the same port and worker address as the Linux image', () => {
    assert.ok(of('COPY').includes('COPY aim/ C:/aim/'));
    assert.ok(of('WORKDIR').includes(String.raw`WORKDIR C:\aim`));
    const env = of('ENV').join(' ');
    for (const pair of ['PORT=8000', 'HOSTNAME=0.0.0.0', 'AIM_WORKER_URL=http://127.0.0.1:8001', String.raw`AIM_CONFIG_DIR=C:\config`, String.raw`AIM_ALLOWED_ROOTS=C:\import`, 'NODE_ENV=production']) {
      assert.ok(env.includes(pair), pair);
    }
    assert.ok(of('VOLUME').includes(String.raw`VOLUME ["C:\\config", "C:\\import"]`));
    assert.ok(of('EXPOSE').includes('EXPOSE 8000'));
    assert.ok(of('CMD').includes(String.raw`CMD ["C:\\node\\node.exe", "start.mjs"]`));
    assert.ok(of('HEALTHCHECK').some((l) => l.includes('/api/health') && l.includes(String.raw`"C:\\node\\node.exe"`)));
  });

  it('takes APP_VERSION as a build argument for the worker, as the Linux image does', () => {
    assert.ok(of('ARG').includes('ARG APP_VERSION='));
    assert.ok(of('ENV').join(' ').includes('APP_VERSION=$APP_VERSION'));
  });

  it('is kept out of the Linux image\'s build context', () => {
    assert.ok(read('.dockerignore').split('\n').includes('Dockerfile.windows'));
  });

  it('has no line that copies from the checkout (its context is dist/, the build folder and this file)', () => {
    for (const line of of('COPY')) assert.ok(/^COPY aim\//.test(line), line);
    assert.ok(!of('ADD').length);
  });
});

describe('the Linux Dockerfile\'s one addition', () => {
  const linux = read('Dockerfile');

  it('NODE_BUILD_OPTIONS is empty unless a build passes it, and then only the web build sees it (the amd64 release passes none)', () => {
    assert.ok(linux.includes('\nARG NODE_BUILD_OPTIONS=\n'));
    assert.ok(linux.includes('RUN if [ -n "$NODE_BUILD_OPTIONS" ]; then export NODE_OPTIONS="$NODE_BUILD_OPTIONS"; fi && pnpm --filter @aim/web build\n'));
    assert.equal(linux.split('NODE_OPTIONS').length - 1, 1, 'no other mention: no ENV, nothing in the runtime image');
    assert.ok(!/^ENV[^\n]*NODE_OPTIONS/m.test(linux));
  });
});
