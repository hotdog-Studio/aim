import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SCRIPT = path.join(import.meta.dirname, '..', '..', '..', '..', 'scripts', 'build-win-helper.mjs');

const SOURCE_DIR = path.join(import.meta.dirname, '..', '..', '..', '..', 'tools', 'win-helper');
const SELFTEST_DIR = path.join(SOURCE_DIR, 'selftest');

/** Where the in-box C# compiler is on this machine (the build script looks in the same place). */
export function cscPath(): string {
  const windows = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  return path.win32.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
}

/** Whether the real-helper tests can run here: Windows, with the compiler. The reason to skip them with, or undefined. */
export function realHelperSkipReason(): string | undefined {
  if (process.platform !== 'win32') return 'the real aim-helper.exe runs on Windows only';
  return existsSync(cscPath()) ? undefined : `no C# compiler at ${cscPath()}`;
}

/**
 * Builds aim-helper.exe once for the calling test file, into a folder of its own, through the product build script
 * (`scripts/build-win-helper.mjs --out=`); `remove()` deletes the folder. The exe is never committed.
 */
export async function buildHelperExe(): Promise<{ exe: string; remove: () => Promise<void> }> {
  const folder = path.join(tmpdir(), `aim-helper-exe-${process.pid}-${Date.now()}`);
  const exe = path.join(folder, 'aim-helper.exe');
  await mkdir(folder, { recursive: true });
  await run(process.execPath, [SCRIPT, `--out=${exe}`], { windowsHide: true });
  return { exe, remove: () => rm(folder, { recursive: true, force: true }) };
}

/**
 * Builds the helper's self-test: the helper's own sources plus the files of tools/win-helper/selftest, whose `Main`
 * (EjectSequenceSelfTest.cs) drives the eject sequence and the refusal rule against a scripted fake volume and then the portable-device
 * cases of WpdSelfTest.cs (no real volume is opened, no device is touched). The self-test is
 * never part of aim-helper.exe: the build script compiles only the `.cs` files directly inside tools/win-helper.
 */
export async function buildSelfTestExe(): Promise<{ exe: string; remove: () => Promise<void> }> {
  const folder = path.join(tmpdir(), `aim-helper-selftest-${process.pid}-${Date.now()}`);
  const exe = path.join(folder, 'selftest.exe');
  await mkdir(folder, { recursive: true });
  const sources = readdirSync(SOURCE_DIR)
    .filter((name) => name.endsWith('.cs'))
    .toSorted((a, b) => a.localeCompare(b))
    .map((name) => path.join(SOURCE_DIR, name));
  const selfTests = readdirSync(SELFTEST_DIR)
    .filter((name) => name.endsWith('.cs'))
    .toSorted((a, b) => a.localeCompare(b))
    .map((name) => path.join(SELFTEST_DIR, name));
  const args = ['/nologo', '/target:exe', '/platform:x64', '/langversion:5', '/warn:4', '/main:AimHelper.EjectSequenceSelfTest', `/out:${exe}`, ...sources, ...selfTests];
  await run(cscPath(), args, { windowsHide: true });
  return { exe, remove: () => rm(folder, { recursive: true, force: true }) };
}
