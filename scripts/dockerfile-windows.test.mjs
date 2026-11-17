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

  it('takes its base from ARG BASE, whose default is the first candidate of scripts/windows-bases.json (the Windows stage chooses among the candidates by what the shipped programs import)', () => {
    const bases = JSON.parse(read('scripts/windows-bases.json'));
    assert.deepEqual(of('FROM'), ['FROM ${BASE}']);
    assert.equal(of('ARG')[0], `ARG BASE=${bases.candidates[0].ref}`, 'the default base is the first candidate, and the ARG comes before FROM (the only ARG that may)');
    assert.ok(windows.indexOf('ARG BASE=') < windows.indexOf('FROM ${BASE}'));
    assert.ok(!/nanoserver|servercore/i.test(instructions.join('\n')), 'aim-helper.exe is a .NET Framework program, which Nano Server cannot run; Server Core left nine shipped programs unable to start (build 5)');
    assert.ok(bases.candidates.every((c) => /^mcr\.microsoft\.com\/windows(?:\/server)?:ltsc20\d\d$/.test(c.ref)), 'Windows Server or Windows images of a long-term release');
  });

  it('leaves the Visual C++ runtime family out of what a candidate base is asked to hold: the pattern matches the four names the Dockerfile installs and checks', () => {
    const bases = JSON.parse(read('scripts/windows-bases.json'));
    assert.equal(typeof bases.installedByDockerfile, 'string');
    const checked = [...(of('RUN').find((l) => l.includes('vc_redist')) ?? '').matchAll(/'((?:vcruntime140|vcruntime140_1|msvcp140|vcomp140)\.dll)'/g)].map((m) => m[1]);
    assert.equal(checked.length, 4);
    for (const name of checked) assert.match(name, new RegExp(bases.installedByDockerfile));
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

  it('installs the Visual C++ runtime from the versioned download address Microsoft publishes, pinned by SHA-256 and verified before it runs, and checks the DLLs are there (argon2, dnglab and Hugin import it; build 3 showed the Server Core base without a working one for argon2)', () => {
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
    assert.ok(of('HEALTHCHECK').some((l) => l.includes('/api/health') && l.includes(String.raw`"C:\\node\\node.exe"`)));
  });

  it('starts the native start through the helper\'s entry, which turns docker stop\'s CTRL_SHUTDOWN_EVENT into the supervisor\'s orderly stop (Task WINSTOP)', () => {
    assert.deepEqual(of('CMD'), [String.raw`CMD ["C:\\aim\\helper\\aim-helper.exe", "entry", "C:\\node\\node.exe", "start.mjs"]`]);
    assert.ok(!instructions.some((l) => l.startsWith('ENTRYPOINT ')), 'no ENTRYPOINT: the CMD is the whole command');
    assert.ok(!instructions.some((l) => l.startsWith('STOPSIGNAL ')), 'a Windows container has no stop signal: docker shuts its compute system down');
  });

  it('sets WaitToKillServiceTimeout and WaitToKillAppTimeout to 120000 ms in the image\'s registry, past docker stop -t 90 and the entry\'s 60 s (whether Windows reads them inside a container is not shown here: the entry\'s first log line prints the values in effect)', () => {
    const run = (of('RUN').find((l) => l.includes('WaitToKillServiceTimeout')) ?? '').replaceAll(/\s+/g, ' ');
    assert.ok(run.includes("$wait = '120000';"), run);
    assert.ok(run.includes(String.raw`$control = 'HKLM:\SYSTEM\CurrentControlSet\Control';`), run);
    assert.ok(run.includes("New-ItemProperty -Force -Path $control -Name 'WaitToKillServiceTimeout' -PropertyType String -Value $wait"), run);
    assert.ok(run.includes(String.raw`$desktops = 'HKCU:\Control Panel\Desktop', 'Registry::HKEY_USERS\.DEFAULT\Control Panel\Desktop';`), run);
    assert.ok(run.includes('foreach ($desktop in $desktops) { if (-not (Test-Path $desktop)) { New-Item -Force -Path $desktop | Out-Null };'), 'a missing Desktop key is made first (New-ItemProperty does not make its key)');
    assert.ok(run.includes("New-ItemProperty -Force -Path $desktop -Name 'WaitToKillAppTimeout' -PropertyType String -Value $wait"), run);
    assert.ok(windows.includes('`docker stop -t 90`') && !/docker stop -t 60|-t 60\b|55 s/.test(windows), 'the comments name the numbers the check and the docs use');
    const at = instructions.findIndex((l) => l.includes('WaitToKillServiceTimeout'));
    assert.ok(at > 0 && !instructions[at - 1].startsWith('RUN '), 'not right after another RUN (Sonar S7031 would have them merged)');
    assert.ok(windows.indexOf('WaitToKillServiceTimeout') < windows.indexOf('COPY aim/'), 'a system setting, made before the app is copied (an app change does not rebuild it)');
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
