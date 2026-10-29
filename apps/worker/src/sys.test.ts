import { afterEach, describe, expect, it } from 'vitest';
import { commandExists, run, setRunner, SysError } from './sys.ts';

const node = process.execPath;

afterEach(() => setRunner(null));

describe('run', () => {
  it('captures stdout and exit code 0', async () => {
    const r = await run(node, ['-e', 'console.log(1)']);
    expect(r).toEqual({ stdout: '1\n', stderr: '', code: 0 });
  });

  it('rejects with SysError on non-zero exit', async () => {
    const err = await run(node, ['-e', 'console.error("boom");process.exit(3)']).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SysError);
    const e = err as SysError;
    expect(e.name).toBe('SysError');
    expect(e.code).toBe(3);
    expect(e.cmd).toBe(node);
    expect(e.stderr).toContain('boom');
    expect(e.message).toContain('exited with code 3');
    expect(e.message).toContain('boom');
  });

  it('resolves non-zero with allowNonZero', async () => {
    const r = await run(node, ['-e', 'process.exit(3)'], { allowNonZero: true });
    expect(r.code).toBe(3);
  });

  it('keeps binary stdout byte-exact under latin1 (no UTF-8 decode)', async () => {
    const bytes = [0, 10, 128, 195, 40, 226, 130, 255];
    const r = await run(node, ['-e', `process.stdout.write(Buffer.from(${JSON.stringify(bytes)}))`], {
      encoding: 'latin1',
    });
    expect([...Buffer.from(r.stdout, 'latin1')]).toEqual(bytes);
  });

  it('does not use a shell', async () => {
    const r = await run(node, ['-e', 'console.log(process.argv[1])', 'a;echo b']);
    expect(r.stdout).toBe('a;echo b\n');
  });

  it('overlays env on process.env', async () => {
    const r = await run(node, ['-e', 'console.log(process.env.AIM_T9, !!process.env.PATH)'], {
      env: { AIM_T9: 'x' },
    });
    expect(r.stdout).toBe('x true\n');
  });

  it('unsets an inherited variable whose env value is undefined', async () => {
    process.env.AIM_T97 = 'inherited';
    try {
      const print = ['-e', 'console.log(process.env.AIM_T97)'];
      expect((await run(node, print)).stdout).toBe('inherited\n');
      expect((await run(node, print, { env: { AIM_T97: undefined } })).stdout).toBe('undefined\n');
    } finally {
      delete process.env.AIM_T97;
    }
  });

  it('reports a timeout as SysError with null code', async () => {
    const err = (await run(node, ['-e', 'setTimeout(()=>{},10000)'], { timeoutMs: 300 }).catch(
      (e: unknown) => e,
    )) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.code).toBeNull();
    expect(err.message).toContain('timed out');
  });

  it('rejects with SysError when the command is missing', async () => {
    const err = await run('definitely-not-here', []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SysError);
    expect((err as SysError).code).toBeNull();
  });
});

describe('setRunner', () => {
  it('invokes the stub instead of execFile and null restores', async () => {
    const calls: string[][] = [];
    setRunner(async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: 'stub', stderr: '', code: 0 };
    });
    expect((await run('lsblk', ['-J'])).stdout).toBe('stub');
    expect(calls).toEqual([['lsblk', '-J']]);
    setRunner(null);
    expect((await run(node, ['-e', 'console.log(1)'])).stdout).toBe('1\n');
  });
});

describe('commandExists', () => {
  it('finds node on PATH', async () => {
    expect(await commandExists('node')).toBe(true);
  });
  it('accepts an explicit path', async () => {
    expect(await commandExists(node)).toBe(true);
  });
  it('is false for unknown commands', async () => {
    expect(await commandExists('definitely-not-here')).toBe(false);
  });
});
