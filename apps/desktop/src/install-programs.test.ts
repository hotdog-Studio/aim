// Whether any program still runs from this install's server folder (`resources\aim`): the installer's `--quit` waits for none. Every case runs on a fake of the system's listing.
import { describe, expect, it, vi } from 'vitest';
import { INSTALL_LISTING_BOUND_MS, createProgramsRunning, listingScript, programsUnder } from './install-programs.ts';
import type { RunTool } from './port-holder.ts';

const DIR = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim`;
const row = (pid: number, file: string): string => `${pid}\t${file}`;
const listing = (...rows: string[]): string => `${rows.join('\r\n')}\r\n`;

describe('programsUnder', () => {
  it('keeps the programs that lie inside the folder, by Windows rules: either slash, any case, an accent, and not a folder that only begins alike', () => {
    const text = listing(
      row(10, String.raw`C:\Windows\System32\svchost.exe`),
      row(11, `${DIR}\\node\\node.exe`),
      row(12, `${DIR.toUpperCase()}\\HELPER\\AIM-HELPER.EXE`),
      row(13, `${DIR.replaceAll('\\', '/')}/tools/ffmpeg/ffmpeg.exe`),
      row(14, `${DIR}-old\\node\\node.exe`),
      row(15, String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\AIM.exe`),
      row(16, DIR),
    );
    expect(programsUnder(text, DIR).map((p) => p.pid)).toEqual([11, 12, 13]);
  });

  it('reads a byte-order mark, blank lines and a line that is not a row without failing', () => {
    const good = row(11, `${DIR}\\node\\node.exe`);
    expect(programsUnder(`\uFEFF\r\n\r\nnot a row\r\n${good}\r\n`, DIR).map((p) => p.pid)).toEqual([11]);
  });
});

describe('createProgramsRunning', () => {
  const make = (run: RunTool) => createProgramsRunning({ platform: 'win32', env: { SystemRoot: String.raw`D:\Win` }, run, installDir: DIR });

  it('is true when a program of the folder runs, asking PowerShell by its absolute path with an argument array and a bound', async () => {
    const run = vi.fn<RunTool>(() => Promise.resolve(listing(row(11, `${DIR}\\node\\node.exe`))));
    expect(await make(run)()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    const [file, args, bound] = run.mock.calls[0] ?? [];
    expect(file).toBe(String.raw`D:\Win\System32\WindowsPowerShell\v1.0\powershell.exe`);
    expect(args).toEqual(['-NoProfile', '-NonInteractive', '-Command', listingScript()]);
    expect(bound).toBe(INSTALL_LISTING_BOUND_MS);
  });

  it('asks the default PowerShell, never a relative program, when SystemRoot is empty', async () => {
    const run = vi.fn<RunTool>(() => Promise.resolve(listing(row(11, `${DIR}\\node\\node.exe`))));
    await createProgramsRunning({ platform: 'win32', env: { SystemRoot: '' }, run, installDir: DIR })();
    expect(run.mock.calls[0]?.[0]).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
  });

  it('is false when none does', async () => {
    expect(await make(() => Promise.resolve(listing(row(10, String.raw`C:\Windows\System32\svchost.exe`))))()).toBe(false);
  });

  it('is true when the listing fails or runs past its bound: nothing is proven gone', async () => {
    expect(await make(() => Promise.reject(new Error('timed out')))()).toBe(true);
  });

  it('is true for a listing that is empty (a listing that lists nothing, not even PowerShell, is not an answer)', async () => {
    expect(await make(() => Promise.resolve(''))()).toBe(true);
  });

  it('the listing script is UTF-8 without a mark and prints a pid and a path, tab-separated, for each process that has a path', () => {
    const script = listingScript();
    expect(script).toContain('UTF8Encoding $false');
    expect(script).toContain('Get-WmiObject Win32_Process');
    expect(script).toContain('ExecutablePath');
    expect(script).toContain('[char]9');
  });
});

describe('createProgramsRunning off Windows', () => {
  it.each(['linux'] as const)('on %s nothing is asked and no program counts as running: the listing is never run', async (platform) => {
    const run = vi.fn<RunTool>(() => Promise.resolve(listing(row(11, '/opt/AIM/resources/aim/node/bin/node'))));
    expect(await createProgramsRunning({ platform, env: {}, run, installDir: '/opt/AIM/resources/aim' })()).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('also when the listing would fail: a Linux --quit never waits out its limit for a question that was never asked', async () => {
    const run = vi.fn<RunTool>(() => Promise.reject(new Error('spawn powershell.exe ENOENT')));
    expect(await createProgramsRunning({ platform: 'linux', env: {}, run, installDir: '/opt/AIM/resources/aim' })()).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});
