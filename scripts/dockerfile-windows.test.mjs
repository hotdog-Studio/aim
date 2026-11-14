// Pins what Dockerfile.windows must keep (the Windows image, built by scripts/ci-images.mjs on an engine that has no BuildKit) and that the
// Linux Dockerfile is not changed by the platform images (no memory option for the web build). The Dockerfiles are text, so these read them; the PowerShell of the RUN steps is parsed (not run)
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

  it('is built on the Windows Server base image (the full Windows API set, with the GDI and graphics DLLs ffmpeg and Hugin import), tag ltsc2025, which the Windows agent runs under Hyper-V (the engine takes ltsc2025 or older)', () => {
    assert.deepEqual(of('FROM'), ['FROM mcr.microsoft.com/windows/server:ltsc2025']);
    assert.ok(!/nanoserver|servercore/i.test(instructions.join('\n')), 'aim-helper.exe is a .NET Framework program, which Nano Server cannot run; on Server Core nine shipped programs ended 0xC0000135 (build 5)');
  });

  it('uses classic-builder syntax only', () => {
    assert.ok(!/^#\s*syntax\s*=/m.test(windows));
    assert.ok(!instructions.some((l) => /^(RUN|COPY|ADD)\s+--/.test(l)), 'no RUN --mount, no COPY --chmod');
    assert.ok(!instructions.some((l) => /^FROM\s+--/.test(l)), 'no FROM --platform');
    assert.equal(of('FROM').length, 1, 'one stage');
  });

  it('takes Node from the official zip, pinned by version and SHA-256, verified in the build, never from an installer', () => {
    const run = of('RUN').find((l) => l.includes('nodejs.org'));
    assert.match(windows, /^ARG NODE_VERSION=24\.\d+\.\d+$/m);
    assert.match(windows, /^ARG NODE_SHA256_X64=[0-9a-f]{64}$/m);
    assert.match(run, /https:\/\/nodejs\.org\/dist\/v\{0\}\/node-v\{0\}-win-x64\.zip/);
    assert.match(run, /Get-FileHash -Algorithm SHA256/);
    assert.match(run, /if \(\$actual -ne \$env:NODE_SHA256_X64\) \{ throw/);
    assert.ok(run.indexOf('Get-FileHash') < run.indexOf('Expand-Archive'), 'the hash is checked before the archive is unpacked');
    assert.ok(!/msiexec|\.msi|Start-Process|\.exe\s+\/(?:s|quiet)/i.test(run.replace('node.exe', '')), 'no installer is run');
  });

  it('installs the Visual C++ runtime from the versioned download address Microsoft publishes, pinned by SHA-256 and verified before it runs, and checks the DLLs are there (Server Core had no current one in builds 3 and 5; argon2, dnglab and Hugin import it)', () => {
    const run = of('RUN').find((l) => l.includes('vc_redist'));
    assert.match(windows, /^ARG VCREDIST_VERSION=14\.\d+\.\d+\.\d+$/m);
    const sha = /^ARG VCREDIST_SHA256_X64=([0-9a-f]{64})$/m.exec(windows)?.[1];
    assert.ok(sha, 'the SHA-256 is pinned in lower case');
    const url = /^ARG VCREDIST_URL_X64=(\S+)$/m.exec(windows)?.[1];
    assert.match(url, /^https:\/\/download\.visualstudio\.microsoft\.com\/download\/pr\/[0-9a-f-]{36}\/[0-9A-F]{64}\/VC_redist\.x64\.exe$/);
    assert.equal(url.split('/').at(-2).toLowerCase(), sha, 'the address carries the SHA-256 of the file as its second to last segment');
    assert.ok(instructions.every((l) => !l.includes('aka.ms')), 'the always-latest link is not fetched (it cannot be pinned)');
    assert.match(run, /Get-FileHash -Algorithm SHA256/);
    assert.match(run, /if \(\$actual -ne \$env:VCREDIST_SHA256_X64\) \{ throw/);
    assert.ok(run.indexOf('Get-FileHash') < run.indexOf('Start-Process'), 'the hash is checked before the installer runs');
    assert.match(run, /-ArgumentList '\/install', '\/quiet', '\/norestart' -Wait -PassThru/);
    assert.match(run, /@\(0, 3010\) -notcontains \$install\.ExitCode/);
    assert.match(run, /if \(\$install\.ExitCode -eq 1638\) \{ Write-Host '[^']*the DLL check below decides' \} elseif/, 'exit 1638 (a newer runtime is already there) does not fail the step; the DLL check decides, and the build output says so');
    assert.ok(run.indexOf('1638') < run.indexOf('foreach ($dll'), 'the DLL check comes after the exit-code rule');
    assert.match(run, /try \{ Invoke-WebRequest [^}]*\} catch \{ throw \('download of vc_redist\.x64\.exe \{0\} from \{1\} failed \(\{2\}\): bump VCREDIST_VERSION, VCREDIST_SHA256_X64 and VCREDIST_URL_X64 together'/, 'a failed download names the three ARGs to bump');
    for (const dll of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'vcomp140.dll']) assert.ok(run.includes(`'${dll}'`), dll);
    assert.ok(windows.indexOf('vc_redist') < windows.indexOf('COPY aim/'), 'before the app is copied');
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
    assert.ok(env.includes('AIM_IN_CONTAINER=1'), 'the worker skips the config folder read-back inside the image: a volume carries the engine default list');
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

describe('the Linux Dockerfile', () => {
  it('is not changed by the platform images: no memory option for the web build, nothing for arm64 (the owner chose no memory cap)', () => {
    const linux = read('Dockerfile');
    assert.ok(!/NODE_BUILD_OPTIONS|NODE_OPTIONS|max-old-space/.test(linux));
    assert.ok(linux.includes('\nRUN pnpm --filter @aim/web build\n'));
  });
});
