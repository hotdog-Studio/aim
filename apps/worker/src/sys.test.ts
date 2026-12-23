import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { constants, existsSync, readFileSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EndTreeOptions } from './sys.ts';
import { createToolResolver, setToolResolver, resolveTool } from './tools.ts';
import type { RunnableTool } from './tools.ts';
import { CIM_UTC_TICKS, LIST_TIMEOUT_MS, WINDOWS_LISTING, commandExists, setKillNote, descendantsOf, deviceHeld, endTree, parseWindowsListing, provenDescendants, realRun, runWindowsListing, run, setProcessTable, setRunner, setStreamRunner, setTreeEnd, setTreePlatform, startTimeOfStat, stream, runTaskkill, treeKiller, SysError } from './sys.ts';
import type { ListedProcess } from './sys.ts';
import { currentPlatform } from '@aim/core/platform';

const node = process.execPath;

afterEach(() => {
  setRunner(null);
  setStreamRunner(null);
  setProcessTable(null);
  setTreeEnd(null);
  setTreePlatform(null);
});

describe('run', () => {
  it('captures stdout and exit code 0', async () => {
    const r = await run(node, ['-e', 'console.log(1)']);
    expect(r).toEqual({ stdout: '1\n', stderr: '', code: 0 });
  }, 15_000); // one cold Node start under the lane's load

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
    expect(e.kind).toBe('exit');
  }, 15_000); // one cold Node start under the lane's load

  it('resolves non-zero with allowNonZero', async () => {
    const r = await run(node, ['-e', 'process.exit(3)'], { allowNonZero: true });
    expect(r.code).toBe(3);
  }, 15_000); // one cold Node start under the lane's load

  it('keeps binary stdout byte-exact under latin1 (no UTF-8 decode)', async () => {
    const bytes = [0, 10, 128, 195, 40, 226, 130, 255];
    const r = await run(node, ['-e', `process.stdout.write(Buffer.from(${JSON.stringify(bytes)}))`], {
      encoding: 'latin1',
    });
    expect([...Buffer.from(r.stdout, 'latin1')]).toEqual(bytes);
  }, 15_000); // one cold Node start under the lane's load

  it('does not use a shell', async () => {
    const r = await run(node, ['-e', 'console.log(process.argv[1])', 'a;echo b']);
    expect(r.stdout).toBe('a;echo b\n');
  }, 15_000); // one cold Node start under the lane's load

  it('overlays env on process.env', async () => {
    const r = await run(node, ['-e', 'console.log(process.env.AIM_T9, !!process.env.PATH)'], {
      env: { AIM_T9: 'x' },
    });
    expect(r.stdout).toBe('x true\n');
  }, 15_000); // one cold Node start under the lane's load

  it('unsets an inherited variable whose env value is undefined', async () => {
    process.env.AIM_T97 = 'inherited';
    try {
      const print = ['-e', 'console.log(process.env.AIM_T97)'];
      expect((await run(node, print)).stdout).toBe('inherited\n');
      expect((await run(node, print, { env: { AIM_T97: undefined } })).stdout).toBe('undefined\n');
    } finally {
      delete process.env.AIM_T97;
    }
  }, 15_000); // two cold Node starts under the lane's load

  it('reports a timeout as SysError with null code', async () => {
    const err = (await run(node, ['-e', 'setTimeout(()=>{},10000)'], { timeoutMs: 300 }).catch(
      (e: unknown) => e,
    )) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.code).toBeNull();
    expect(err.message).toContain('timed out');
    expect(err.kind).toBe('timeout');
  }, 30_000); // a cold Node start, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load

  it('rejects with SysError when the command is missing', async () => {
    const err = await run('definitely-not-here', []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SysError);
    expect((err as SysError).code).toBeNull();
    expect((err as SysError).kind).toBe('failed');
  });

  describe('with a signal (the abortable open)', () => {
    it('kills the child when the signal aborts and rejects with the aborted kind, even with allowNonZero', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'aim-run-abort-'));
      const started = path.join(dir, 'started');
      try {
        const controller = new AbortController();
        const running = run(node, ['-e', `require("node:fs").writeFileSync(${JSON.stringify(started)}, "x"); setTimeout(() => {}, 30000)`], {
          signal: controller.signal,
          allowNonZero: true,
          timeoutMs: 60_000,
        });
        // The child is up once it has written its marker; only then does the cancel arrive.
        await vi.waitFor(() => expect(readFileSync(started, 'utf8')).toBe('x'), { timeout: 10_000 });
        controller.abort();
        const err = (await running.catch((e: unknown) => e)) as SysError;
        expect(err).toBeInstanceOf(SysError);
        expect(err.kind).toBe('aborted');
        expect(err.code).toBeNull();
        expect(err.message).toContain('aborted');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000); // a cold Node start, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load

    it('realRun on a signal that already aborted rejects, and does not throw at the call (it is not an async function)', async () => {
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = realRun('node', ['-e', '0'], { signal: AbortSignal.abort() });
      }).not.toThrow();
      await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    });

    it('starts no child for a signal that already aborted', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'aim-run-aborted-'));
      const marker = path.join(dir, 'ran');
      try {
        const err = (await run(node, ['-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`], { signal: AbortSignal.abort() }).catch(
          (e: unknown) => e,
        )) as SysError;
        expect(err).toBeInstanceOf(SysError);
        expect(err.kind).toBe('aborted');
        await new Promise((resolve) => setTimeout(resolve, 500));
        await expect(access(marker)).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('resolves as usual when the command finishes before any abort', async () => {
      const controller = new AbortController();
      const result = await run(node, ['-e', 'console.log("ok")'], { signal: controller.signal });
      expect(result).toEqual({ stdout: 'ok\n', stderr: '', code: 0 });
      controller.abort();
    }, 15_000); // one cold Node start under the lane's load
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
  }, 15_000); // one cold Node start under the lane's load
});

describe('deviceHeld', () => {
  it('is false for a device nothing holds (a file stands in for a block device)', async () => {
    expect(await deviceHeld(process.execPath)).toBe(false);
  });
  it('opens read-only and exclusive, and closes the handle it opened', async () => {
    const close = vi.fn(async () => {});
    const opener = vi.fn(async () => ({ close }));
    expect(await deviceHeld('/dev/sdb1', opener)).toBe(false);
    expect(opener).toHaveBeenCalledWith('/dev/sdb1', constants.O_RDONLY | constants.O_EXCL);
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('is true on EBUSY, and rejects any other error from the open', async () => {
    const busy = async () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    };
    expect(await deviceHeld('/dev/sdb1', busy)).toBe(true);
    const denied = async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    };
    await expect(deviceHeld('/dev/sdb1', denied)).rejects.toMatchObject({ code: 'EACCES' });
  });
  it('rejects, not true, for a device that is not there: EBUSY alone means held', async () => {
    await expect(deviceHeld(path.join(tmpdir(), 'aim-no-such-device'))).rejects.toMatchObject({ code: 'ENOENT' });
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
    // The lookup stats every PATH directory, with every PATHEXT extension on Windows, one after the other: an empty PATH keeps the case off the host's directories, which a loaded box reads slowly.
    const empty = await mkdtemp(path.join(tmpdir(), 'aim-path-'));
    try {
      vi.stubEnv('PATH', empty);
      expect(await commandExists('definitely-not-here')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(empty, { recursive: true, force: true });
    }
  });
  describe('on a PATH holding a directory and a non-executable file', () => {
    let dir = '';
    let savedPath: string | undefined;
    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'aim-cmd-'));
      await mkdir(path.join(dir, 'a-directory'));
      await writeFile(path.join(dir, 'not-executable'), 'x', { mode: 0o644 });
      await writeFile(path.join(dir, 'runnable'), 'x', { mode: 0o755 });
      savedPath = process.env.PATH;
      process.env.PATH = dir;
    });
    afterEach(async () => {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      await rm(dir, { recursive: true, force: true });
    });
    it('is false for a directory', async () => {
      expect(await commandExists('a-directory')).toBe(false);
      expect(await commandExists(path.join(dir, 'a-directory'))).toBe(false);
    });
    it.skipIf(process.platform !== 'win32')('on Windows PATHEXT decides: an extensionless file is no command, a .cmd is, bare or named (Windows only: PATHEXT, the twin of the exec-bit case)', async () => {
      await writeFile(path.join(dir, 'shim'), 'x');
      await writeFile(path.join(dir, 'tool.cmd'), 'x');
      expect(await commandExists('shim')).toBe(false);
      expect(await commandExists('tool')).toBe(true);
      expect(await commandExists('tool.cmd')).toBe(true);
    });
    it.skipIf(process.platform === 'win32')('is false for a file without the execute bit, true with it (POSIX only: exec bits; PATHEXT is the Windows twin)', async () => {
      expect(await commandExists('not-executable')).toBe(false);
      expect(await commandExists('runnable')).toBe(true);
    });
  });
});

describe('stream', () => {
  const lines = async (script: string, opts: Parameters<typeof stream>[2] = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const result = await stream(node, ['-e', script], { ...opts, onStdoutLine: (l) => out.push(l), onStderrLine: (l) => err.push(l) });
    return { out, err, result };
  };

  it('hands over stdout and stderr line by line, the last line without a newline too', async () => {
    const { out, err, result } = await lines('process.stdout.write("a\\nb\\r\\nc\\rd"); process.stderr.write("e1\\ne2")');
    expect(out).toEqual(['a', 'b', 'c', 'd']);
    expect(err).toEqual(['e1', 'e2']);
    expect(result).toEqual({ code: 0, stderrTail: ['e1', 'e2'] });
  }, 15_000); // one cold Node start under the lane's load

  it('keeps a line that arrives in pieces whole', async () => {
    const script = 'process.stdout.write("hel"); setTimeout(() => process.stdout.write("lo\\nwor"), 50); setTimeout(() => process.stdout.write("ld\\n"), 100)';
    expect((await lines(script)).out).toEqual(['hello', 'world']);
  }, 15_000); // one cold Node start under the lane's load

  it('keeps only the last stderrTailLines non-empty stderr lines', async () => {
    const { result } = await lines('for (let i = 1; i <= 7; i++) console.error(i === 4 ? "" : "line" + i)', { stderrTailLines: 3 });
    expect(result.stderrTail).toEqual(['line5', 'line6', 'line7']);
  }, 15_000); // one cold Node start under the lane's load

  it('rejects with a SysError carrying the exit code and the stderr tail', async () => {
    const err = (await stream(node, ['-e', 'console.error("one"); console.error("two"); process.exit(4)']).catch((e: unknown) => e)) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.code).toBe(4);
    expect(err.stderr).toBe('one\ntwo');
    expect(err.message).toContain('exited with code 4');
    expect(err.message).toContain('two');
    expect(err.kind).toBe('exit');
  }, 15_000); // one cold Node start under the lane's load

  it('resolves a non-zero exit with allowNonZero', async () => {
    const { result } = await lines('process.exit(2)', { allowNonZero: true });
    expect(result).toEqual({ code: 2, stderrTail: [] });
  }, 15_000); // one cold Node start under the lane's load

  it('kills the child on a timeout and says so', async () => {
    const err = (await stream(node, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 }).catch((e: unknown) => e)) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.code).toBeNull();
    expect(err.message).toContain('timed out after 300ms');
    expect(err.kind).toBe('timeout');
  }, 30_000); // a cold Node start, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load

  it('kills the child when the signal aborts, keeping what it said on stderr', async () => {
    const controller = new AbortController();
    const err = (await stream(node, ['-e', 'console.error("working"); setTimeout(() => {}, 10000)'], {
      signal: controller.signal,
      onStderrLine: () => controller.abort(),
    }).catch((e: unknown) => e)) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.code).toBeNull();
    expect(err.message).toContain('aborted');
    expect(err.stderr).toBe('working');
    expect(err.kind).toBe('aborted');
  }, 30_000); // a cold Node start, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load

  describe.skipIf(process.platform === 'win32')('and what the tool started (POSIX only: sh, /proc and process groups; the Windows twin is "on Windows")', () => {
    /** Whether a process is running: it exists and is not a zombie waiting for a reaper (a container's PID 1 may not reap). */
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      try {
        return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch {
        return true; // no /proc: it exists
      }
    };
    /** Polls briefly for the process to be gone: the kill is asynchronous. */
    const goneWithin = async (pid: number, tries = 100): Promise<boolean> => {
      if (!alive(pid)) return true;
      if (tries === 0) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return goneWithin(pid, tries - 1);
    };
    const started: number[] = [];
    afterEach(() => {
      for (const pid of started.splice(0)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone, as it should be
        }
      }
    });

    /**
     * Tools that start a child, print its pid and wait for it, the way `hugin_executor` waits on `nona` and `enblend`: `sh` with a
     * background `sleep` (the child stays in the tool's group), and a Node process whose child is `detached`, so it leads a group of
     * its own as the shells wxWidgets starts do (the case a group kill alone misses, found with the real `hugin_executor`).
     */
    const tools: Record<string, [string, string[]]> = {
      "in the tool's group": ['sh', ['-c', 'sleep 30 & echo $!; wait']],
      'in a group of its own': [
        node,
        ['-e', 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 30000)'],
      ],
    };

    const withGrandchild = ([cmd, args]: [string, string[]], opts: Parameters<typeof stream>[2], onPid: (pid: number) => void) =>
      stream(cmd, args, {
        ...opts,
        onStdoutLine: (line) => {
          started.push(Number(line));
          onPid(Number(line));
        },
      }).then(
        () => new SysError(cmd, args, 0, '', 'the tool finished'),
        (e: unknown) => e as SysError,
      );

    it.each(Object.keys(tools))('ends a child the tool started, %s, when the signal aborts', async (where) => {
      const controller = new AbortController();
      let grandchild = 0;
      const err = await withGrandchild(tools[where]!, { signal: controller.signal }, (pid) => {
        grandchild = pid;
        controller.abort();
      });
      expect(err.message).toContain('aborted');
      expect(grandchild).toBeGreaterThan(1);
      expect(await goneWithin(grandchild)).toBe(true);
    }, 15_000); // two cold Node starts and the kill under the lane's load

    it.each(Object.keys(tools))('ends a child the tool started, %s, when the tool times out', async (where) => {
      let grandchild = 0;
      const err = await withGrandchild(tools[where]!, { timeoutMs: 3_000 }, (pid) => {
        grandchild = pid;
      });
      expect(err.message).toContain('timed out after 3000ms');
      expect(grandchild).toBeGreaterThan(1);
      expect(await goneWithin(grandchild)).toBe(true);
    }, 15_000);

    it('ends a child the tool of a `run` started when its signal aborts (restic starts rclone below it)', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'aim-run-tree-'));
      const pidFile = path.join(dir, 'pid');
      try {
        const controller = new AbortController();
        const running = run('sh', ['-c', `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`], { signal: controller.signal });
        await vi.waitFor(() => expect(Number(readFileSync(pidFile, 'utf8'))).toBeGreaterThan(1), { timeout: 10_000 });
        const grandchild = Number(readFileSync(pidFile, 'utf8'));
        started.push(grandchild);
        controller.abort();
        const err = (await running.catch((e: unknown) => e)) as SysError;
        expect(err.kind).toBe('aborted');
        expect(await goneWithin(grandchild)).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 15_000);

    it('ends a sleeper that ignores SIGTERM, leads a group of its own and outlives the tool that started it, when the signal aborts (the real /proc)', async () => {
      // The tool dies on SIGTERM; its child (own group, SIGTERM ignored) is then adopted by init or a subreaper and only the SIGKILL of the
      // pid-and-start-time record can end it. Which adopter this box has is not decided here: on Linux the real /proc readers run.
      const sleeper = 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000)';
      const tool: [string, string[]] = [
        node,
        ['-e', `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(sleeper)}], { detached: true, stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 30000)`],
      ];
      const controller = new AbortController();
      let grandchild = 0;
      const err = await withGrandchild(tool, { signal: controller.signal }, (pid) => {
        grandchild = pid;
        controller.abort();
      });
      expect(err.message).toContain('aborted');
      expect(grandchild).toBeGreaterThan(1);
      expect(await goneWithin(grandchild, 300)).toBe(true);
    }, 20_000);

    it('signals again, at SIGKILL, what a surviving descendant started during the grace', async () => {
      // pids no process holds on any box this runs on: the fake process.kill below never lets a signal reach them.
      const first = 4_100_001;
      const later = 4_100_002;
      let toolPid = 0;
      let reads = 0;
      setProcessTable({
        // The first read (before SIGTERM) sees one descendant of the tool; the second (when SIGKILL is due) a grandchild below it too.
        proc: () => {
          reads += 1;
          const table = new Map([[first, toolPid]]);
          return reads === 1 ? table : table.set(later, first);
        },
        ps: () => {
          throw new Error('the /proc reader answered');
        },
      });
      const sent: Array<[number, string | number | undefined]> = [];
      const realKill = process.kill.bind(process);
      const spy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
        if (pid !== first && pid !== later) return realKill(pid, sig);
        sent.push([pid, sig]);
        return true;
      });
      const controller = new AbortController();
      try {
        // A tool that ignores SIGTERM, so the SIGKILL timer fires (2 s) and the group kill is what ends it.
        const err = (await stream(node, ['-e', 'process.on("SIGTERM", () => {}); console.log(process.pid); setTimeout(() => {}, 30000)'], {
          signal: controller.signal,
          onStdoutLine: (line) => {
            toolPid = Number(line);
            started.push(toolPid);
            controller.abort();
          },
        }).catch((e: unknown) => e)) as SysError;
        expect(err.message).toContain('aborted');
      } finally {
        spy.mockRestore();
      }
      expect(reads).toBe(2);
      expect(sent).toEqual([
        [first, 'SIGTERM'],
        [first, 'SIGKILL'],
        [later, 'SIGKILL'],
      ]);
    }, 15_000);
  });

  it('does not start a child for a signal that already aborted', async () => {
    const err = (await stream(node, ['-e', 'console.log(1)'], { signal: AbortSignal.abort() }).catch((e: unknown) => e)) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.message).toContain('aborted');
    expect(err.kind).toBe('aborted');
  });

  it('gives a SysError built by hand a kind from its code: an exit for a number, a failure for none', () => {
    expect(new SysError('x', [], 2, '').kind).toBe('exit');
    expect(new SysError('x', [], null, '', 'x went away').kind).toBe('failed');
    expect(new SysError('x', [], null, '', 'x timed out after 5ms', 'timeout').kind).toBe('timeout');
  });

  it('starts no child when the signal aborts while the command is being looked up', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-stream-race-'));
    const marker = path.join(dir, 'ran');
    try {
      const controller = new AbortController();
      const running = stream(node, ['-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`], { signal: controller.signal });
      // `stream` is parked on the PATH lookup; the abort lands before it resumes.
      controller.abort();
      const err = (await running.catch((e: unknown) => e)) as SysError;
      expect(err).toBeInstanceOf(SysError);
      expect(err.message).toContain('aborted');
      // A child that had been started would have written its marker by now.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await expect(access(marker)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('says "<cmd> not found" for a command that is not on the PATH', async () => {
    const err = await stream('definitely-not-here', []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SysError);
    expect((err as Error).message).toBe('definitely-not-here not found');
  });

  it('writes stdin to the child and closes it; a string and bytes alike', async () => {
    const echo = 'process.stdin.pipe(process.stdout)';
    const text = await lines(echo, { stdin: '{"a":"é"}\nsecond' });
    expect(text.out).toEqual(['{"a":"é"}', 'second']);
    const bytes = await lines(echo, { stdin: new TextEncoder().encode('raw bytes\n') });
    expect(bytes.out).toEqual(['raw bytes']);
  }, 15_000); // two cold Node starts under the lane's load

  it('gives a child that was given no stdin a closed one', async () => {
    const { out } = await lines('process.stdin.on("end", () => console.log("closed")); process.stdin.resume()');
    expect(out).toEqual(['closed']);
  }, 15_000); // one cold Node start under the lane's load

  it('does not fail on a child that exits without reading a large stdin', async () => {
    const { result } = await lines('process.exit(0)', { stdin: 'x'.repeat(4 * 1024 * 1024) });
    expect(result.code).toBe(0);
  }, 15_000); // one cold Node start under the lane's load

  it('never uses a shell, and overlays env and cwd', async () => {
    const dir = process.cwd();
    const { out } = await lines('console.log(process.argv[1], process.env.AIM_T102, process.cwd())', { env: { AIM_T102: 'x' }, cwd: dir });
    expect(out).toEqual([`undefined x ${dir}`]);
    const seen: string[] = [];
    await stream(node, ['-e', 'console.log(process.argv[1])', 'a;echo b'], { onStdoutLine: (l) => seen.push(l) });
    expect(seen).toEqual(['a;echo b']);
  }, 15_000); // two cold Node starts under the lane's load
});

describe('descendantsOf and where the process table comes from', () => {
  it('reads the table from /proc when it answers, and never runs ps then', () => {
    setProcessTable({
      proc: () => new Map([[11, 10], [12, 11], [20, 1]]),
      ps: () => {
        throw new Error('ps ran');
      },
    });
    expect(descendantsOf(10)).toEqual([11, 12]);
  });

  it('falls back to the text of ps where there is no /proc: children, grandchildren, blank and odd lines skipped', () => {
    setProcessTable({
      proc: () => undefined,
      ps: () => '    1     0\n   10     1\n   11    10\n   12    11\n   13    11\n   20     1\n\nnot a line\n   x  y\n',
    });
    expect(descendantsOf(10)).toEqual([11, 12, 13]);
    expect(descendantsOf(20)).toEqual([]);
  });

  it('finds nothing (an empty table) when neither /proc nor ps answers', () => {
    setProcessTable({
      proc: () => undefined,
      ps: () => {
        throw new Error('spawn ps ENOENT');
      },
    });
    expect(descendantsOf(10)).toEqual([]);
  });

  it('terminates on a table that loops back on itself', () => {
    setProcessTable({ proc: () => new Map([[11, 10], [10, 11]]), ps: () => '' });
    expect(descendantsOf(10)).toEqual([11, 10]);
  });
});

describe('setStreamRunner', () => {
  it('invokes the stub instead of spawn and null restores', async () => {
    setStreamRunner(async (cmd, args, opts) => {
      opts?.onStdoutLine?.(`${cmd} ${args.join(' ')}`);
      return { code: 0, stderrTail: [] };
    });
    const seen: string[] = [];
    await stream('ffmpeg', ['-version'], { onStdoutLine: (l) => seen.push(l) });
    expect(seen).toEqual(['ffmpeg -version']);
    setStreamRunner(null);
    const real: string[] = [];
    await stream(node, ['-e', 'console.log(1)'], { onStdoutLine: (l) => real.push(l) });
    expect(real).toEqual(['1']);
  }, 15_000); // one cold Node start under the lane's load
});

describe('endTree', () => {
  /** The calls a fake taskkill saw, and what it answers. */
  const fakeTaskkill = (answer: { code: number | null; stderr: string } | Error = { code: 0, stderr: '' }) => {
    const calls: Array<[string, string[]]> = [];
    const taskkill: NonNullable<EndTreeOptions['taskkill']> = async (file, args) => {
      calls.push([file, args]);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { calls, taskkill };
  };

  describe('on win32, through an injected process list and taskkill', () => {
    const tool = 4321;
    /** A process list in which the tool began at tick 1000 and its child at 1500, its grandchild at 1600. */
    const family: ListedProcess[] = [
      { pid: 100, ppid: 4, started: '10' },
      { pid: tool, ppid: 100, started: '1000' },
      { pid: 4400, ppid: tool, started: '1500' },
      { pid: 4500, ppid: 4400, started: '1600' },
    ];
    const toolOnly: ListedProcess[] = [{ pid: tool, ppid: 100, started: '1000' }];
    /** A list that answers with `lists` in turn and counts how often (and with what bound) it was asked. */
    const listing = (...lists: ListedProcess[][]) => {
      const asked: number[] = [];
      const read: NonNullable<EndTreeOptions['listProcesses']> = async (_env, timeoutMs) => {
        asked.push(timeoutMs);
        return lists[asked.length - 1] ?? [];
      };
      return Object.assign(read, { asked });
    };
    const unreadable = async (): Promise<ListedProcess[]> => {
      throw new Error('powershell did not answer');
    };

    it.each([true, false])('ends the tool and the descendants the list proves with <SystemRoot>\\System32\\taskkill.exe /F /PID ..., and never /T (grace %s)', async (grace) => {
      const { calls, taskkill } = fakeTaskkill();
      const signals: Array<[number, string]> = [];
      const wait = vi.fn(async () => {});
      await endTree(tool, {
        platform: 'win32',
        grace,
        taskkill,
        listProcesses: listing(family),
        env: { SystemRoot: 'D:\\Win' },
        wait,
        signalProcess: (pid, signal) => signals.push([pid, signal]),
      });
      expect(calls).toEqual([['D:\\Win\\System32\\taskkill.exe', ['/F', '/PID', '4321', '/PID', '4400', '/PID', '4500']]]);
      expect(signals).toEqual([]);
      expect(wait).not.toHaveBeenCalled();
    });

    it('starts PowerShell once per end, with the bound it was given, even for a tool whose list shows no descendants', async () => {
      const { taskkill } = fakeTaskkill();
      const once = listing(toolOnly, family);
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: once, fallback: () => undefined, listTimeoutMs: 1234 });
      expect(once.asked).toEqual([1234]);
      const byDefault = listing(family, family);
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: byDefault });
      expect(byDefault.asked).toEqual([LIST_TIMEOUT_MS]);
    });

    // Measured on this PC (Windows 11, 12 cores, PowerShell 5.1, `runWindowsListing` timed from the call to the parsed answer, about 350 processes): 10 warm runs 1.00 to 1.47 s (median 1.14 s);
    // 10 cold runs, 20 s apart, 0.98 to 3.36 s (median 1.13 s, one outlier); under 12 and under 24 CPU-bound processes 1.01 to 1.09 s (10 runs each). The earlier 5 s bound was 3.4 times the
    // worst ordinary run and the 1 s of rcd's end below every one of them. 10 s is 7 times the ordinary worst and 3 times the one outlier: a list that long is wedged.
    it('the default bound of the process list is above the slowest list measured (3.4 s), with room: a list that merely takes its time is not cut', () => {
      const slowestMeasuredMs = 3_400;
      expect(LIST_TIMEOUT_MS).toBeGreaterThanOrEqual(slowestMeasuredMs * 2);
      expect(LIST_TIMEOUT_MS).toBe(10_000);
    });

    it('never ends a stranger that recorded the tool’s pid as its parent but began before the tool (the parent that held the pid had ended)', async () => {
      // 4999 began at tick 40, long before the tool (1000): its recorded parent pid is the one this tool now has. Its own child began later than it.
      const withStranger: ListedProcess[] = [...family, { pid: 4999, ppid: tool, started: '40' }, { pid: 5001, ppid: 4999, started: '900' }];
      const { calls, taskkill } = fakeTaskkill();
      await endTree(tool, { platform: 'win32', grace: false, taskkill, listProcesses: listing(withStranger) });
      const named = calls.flatMap(([, args]) => args);
      expect(named).toContain('4400');
      expect(named).not.toContain('4999');
      expect(named).not.toContain('5001');
      expect(named).not.toContain('/T');
    });

    it('ends the tool through the handle the caller holds, and only its descendants by pid', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const killed: string[] = [];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(family), fallback: (signal) => killed.push(signal) });
      expect(killed).toEqual(['SIGKILL']);
      expect(calls.map(([, args]) => args)).toEqual([['/F', '/PID', '4400', '/PID', '4500']]);
    });

    it('asks nothing of taskkill for a tool without descendants that it ends through its handle', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const killed: string[] = [];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(toolOnly), fallback: (signal) => killed.push(signal) });
      expect(killed).toEqual(['SIGKILL']);
      expect(calls).toEqual([]);
    });

    it('still ends the tool through its handle when a list that read cleanly does not hold it (a line with no readable creation time is left out)', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const killed: string[] = [];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing([{ pid: 100, ppid: 4, started: '10' }]), fallback: (signal) => killed.push(signal) });
      expect(killed).toEqual(['SIGKILL']);
      expect(calls).toEqual([]);
    });

    it('ends nothing by pid for a tool a clean list does not hold when no handle proves the pid is the tool’s', async () => {
      const { calls, taskkill } = fakeTaskkill();
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing([{ pid: 100, ppid: 4, started: '10' }]) });
      expect(calls).toEqual([]);
    });

    it('takes a process on the tool’s pid that began after the tool was spawned as a stranger that recycled the pid: its children are not ended, the handle still ends a live tool', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const killed: string[] = [];
      // The tool was spawned at epoch ms 0, which is .NET tick 621355968000000000; the entry on its pid began ten seconds later.
      const later: ListedProcess[] = [
        { pid: tool, ppid: 100, started: '621355968100000000' },
        { pid: 6000, ppid: tool, started: '621355968100000001' },
      ];
      await endTree(tool, { platform: 'win32', grace: false, taskkill, listProcesses: listing(later), startedAt: 0, warn: () => undefined, fallback: (signal) => killed.push(signal) });
      expect(killed).toEqual(['SIGKILL']);
      expect(calls).toEqual([]);
    });

    it('ends nothing of a stranger that recycled the pid of a tool that has exited: the tool is gone, and its entry and its children are the stranger’s', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const killed: string[] = [];
      const warn = vi.fn();
      const recycled: ListedProcess[] = [
        { pid: tool, ppid: 100, started: '621355968100000000' },
        { pid: 6000, ppid: tool, started: '621355968100000001' },
      ];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(recycled), startedAt: 0, exited: () => true, warn, fallback: (signal) => killed.push(signal) });
      expect(killed).toEqual([]);
      expect(calls).toEqual([]);
      expect(String(warn.mock.calls[0]?.[0])).toContain('may still be running');
    });

    it('ends none of the children of a tool that is gone from the snapshot, whatever their recorded parent pid and time, and says they may still run', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const warn = vi.fn();
      // The tool began at tick 1000 and ended before the list was read; two processes still name its pid as their parent, one born after it, one before.
      const orphans: ListedProcess[] = [
        { pid: 4400, ppid: tool, started: '1500' },
        { pid: 4401, ppid: tool, started: '500' },
      ];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(orphans), startedAt: Date.now(), exited: () => true, warn });
      expect(calls).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('may still be running'));
    });

    it('accepts an entry that began within the clock slack of the spawn bound and refuses one tick past it', async () => {
      const bound = 621_355_968_000_000_000n + 500_000n;
      for (const [started, ends] of [[bound, true], [bound + 1n, false]] as const) {
        const { calls, taskkill } = fakeTaskkill();
        const list: ListedProcess[] = [
          { pid: tool, ppid: 100, started: String(started) },
          { pid: 4400, ppid: tool, started: String(started + 10n) },
        ];
        await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(list), startedAt: 0, exited: () => true, warn: () => undefined });
        expect(calls.length > 0, String(started)).toBe(ends);
      }
    });

    it('proves descendants of a tool that exited after the list was read against its own entry when that entry is not later than the spawn bound', async () => {
      const { calls, taskkill } = fakeTaskkill();
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(family), startedAt: Date.now(), exited: () => true });
      expect(calls.map(([, args]) => args)).toEqual([['/F', '/PID', '4400', '/PID', '4500']]);
    });

    it('still ends the descendants the list proved when the tool exited while the list was made, and does not end the tool by its pid', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const killed: string[] = [];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(family), exited: () => true, fallback: (signal) => killed.push(signal) });
      expect(killed).toEqual([]);
      expect(calls.map(([, args]) => args)).toEqual([['/F', '/PID', '4400', '/PID', '4500']]);
      const direct = fakeTaskkill();
      await endTree(tool, { platform: 'win32', grace: true, taskkill: direct.taskkill, listProcesses: listing(family), exited: () => true });
      expect(direct.calls.map(([, args]) => args)).toEqual([['/F', '/PID', '4400', '/PID', '4500']]);
    });

    it('ends the tool through its handle, and says in words that what it started may be left running, when the list cannot be read', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const warn = vi.fn();
      const killed: string[] = [];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: unreadable, warn, fallback: (signal) => killed.push(signal) });
      expect(killed).toEqual(['SIGKILL']);
      expect(calls).toEqual([]);
      expect(String(warn.mock.calls[0]?.[0])).toContain('powershell did not answer');
      expect(String(warn.mock.calls[0]?.[0])).toContain('may be left running');
    });

    it('never lets a note that throws keep the tool from being ended (a log that cannot be written)', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const killed: string[] = [];
      const warn = vi.fn(() => {
        throw new Error('the log is closed');
      });
      await expect(endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: unreadable, warn, fallback: (signal) => killed.push(signal) })).resolves.toBeUndefined();
      expect(killed).toEqual(['SIGKILL']);
      expect(warn).toHaveBeenCalled();
      // And the descendants a clean list proved are still ended when the tool is not matched and the note throws.
      await expect(endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing([{ pid: 100, ppid: 4, started: '10' }]), warn, fallback: (signal) => killed.push(signal) })).resolves.toBeUndefined();
      expect(killed).toEqual(['SIGKILL', 'SIGKILL']);
      expect(calls).toEqual([]);
    });

    it('leaves out an entry whose creation time is not whole digits instead of throwing on it', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const odd = [...family, { pid: 4700, ppid: tool, started: 'x1' }] as ListedProcess[];
      await expect(endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(odd), startedAt: Date.now() })).resolves.toBeUndefined();
      expect(calls.flatMap(([, args]) => args)).not.toContain('4700');
      expect(calls.flatMap(([, args]) => args)).toContain('4400');
    });

    it('ends the tool alone by pid when the list cannot be read and there is no handle, and not a tool that exited meanwhile', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const warn = vi.fn();
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: unreadable, warn });
      expect(calls.map(([, args]) => args)).toEqual([['/F', '/PID', '4321']]);
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: unreadable, warn, exited: () => true });
      expect(calls).toHaveLength(1);
    });

    it.each([{}, { SystemRoot: '' }])('falls back to C:\\Windows when SystemRoot is unset or empty (%j)', async (env) => {
      const { calls, taskkill } = fakeTaskkill();
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(family), env });
      expect(calls[0]?.[0]).toBe('C:\\Windows\\System32\\taskkill.exe');
    });

    it('takes a pid that is already gone (exit 128) as the tree having ended by itself: no warning', async () => {
      const { taskkill } = fakeTaskkill({ code: 128, stderr: 'ERROR: The process "7" not found.' });
      const warn = vi.fn();
      await endTree(tool, { platform: 'win32', grace: false, taskkill, listProcesses: listing(family), warn });
      expect(warn).not.toHaveBeenCalled();
    });

    it("logs any other failure and still resolves, so it never replaces the caller's own error", async () => {
      const refused = fakeTaskkill({ code: 1, stderr: 'ERROR: Access is denied.' });
      const warn = vi.fn();
      await expect(endTree(tool, { platform: 'win32', grace: false, taskkill: refused.taskkill, listProcesses: listing(toolOnly), warn })).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('Access is denied');

      const missing = fakeTaskkill(new Error('spawn ENOENT'));
      const warnAgain = vi.fn();
      await expect(endTree(tool, { platform: 'win32', grace: false, taskkill: missing.taskkill, listProcesses: listing(toolOnly), warn: warnAgain })).resolves.toBeUndefined();
      expect(warnAgain).toHaveBeenCalledTimes(1);
      expect(String(warnAgain.mock.calls[0]?.[0])).toContain('spawn ENOENT');
    });

    it('reads the list text PowerShell prints: a line whose pids are not whole numbers is left out, a creation time that could not be read stays empty, the name is the rest of the line', () => {
      expect(parseWindowsListing('4,0,1,System\r\n100,4,639000000000000000,node.exe\r\nnot,a,line\r\n7,8\r\n9,2,,odd, name.exe\r\n\r\n')).toEqual([
        { pid: 4, ppid: 0, started: '1', name: 'System' },
        { pid: 100, ppid: 4, started: '639000000000000000', name: 'node.exe' },
        { pid: 9, ppid: 2, started: '', name: 'odd, name.exe' },
      ]);
    });

    it('says once, by pid and name, what the parent-pid rule finds below the tool but the proof leaves out (a creation time that could not be read), and ends only the proven', async () => {
      const { calls, taskkill } = fakeTaskkill();
      const warn = vi.fn();
      const list: ListedProcess[] = [
        { pid: tool, ppid: 100, started: '1000', name: 'tool.exe' },
        { pid: 4400, ppid: tool, started: '1500', name: 'proven.exe' },
        { pid: 4410, ppid: tool, started: '', name: 'unread.exe' },
        { pid: 4411, ppid: 4410, started: '1700', name: 'below-unread.exe' },
        { pid: 4420, ppid: 4400, started: '', name: 'unread-grandchild.exe' },
        { pid: 4999, ppid: tool, started: '40', name: 'stranger.exe' },
      ];
      await endTree(tool, { platform: 'win32', grace: true, taskkill, listProcesses: listing(list), startedAt: Date.now(), warn, fallback: () => undefined });
      expect(calls.map(([, args]) => args)).toEqual([['/F', '/PID', '4400']]);
      const said = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.startsWith('Left running'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('4410 (unread.exe)');
      expect(said[0]).toContain('4411 (below-unread.exe)');
      expect(said[0]).toContain('4420 (unread-grandchild.exe)');
      expect(said[0]).not.toContain('4400 (');
      expect(said[0]).not.toContain('4999');
    });

    it('skips an entry whose creation time is not all digits as a member and as a parent, whatever BigInt makes of an empty text', () => {
      const list: ListedProcess[] = [
        { pid: 10, ppid: 1, started: '1000' },
        { pid: 11, ppid: 10, started: '' },
        { pid: 12, ppid: 11, started: '1700' },
        { pid: 13, ppid: 10, started: '1600' },
      ];
      expect(provenDescendants(list, { pid: 10, started: '1000' })).toEqual([13]);
      // An empty-time parent and an empty-time child, and a root whose own time is unread: nothing is proven.
      const bothUnread: ListedProcess[] = [
        { pid: 20, ppid: 1, started: '' },
        { pid: 21, ppid: 20, started: '' },
      ];
      expect(provenDescendants(bothUnread, { pid: 20, started: '' })).toEqual([]);
      expect(provenDescendants([{ pid: 30, ppid: 1, started: '5' }, { pid: 31, ppid: 30, started: '' }], { pid: 30, started: '5' })).toEqual([]);
    });

    it('says nothing of the kind when every creation time could be read, and names an entry with no name or an empty one by a question mark', async () => {
      const quiet = vi.fn();
      await endTree(tool, { platform: 'win32', grace: true, taskkill: fakeTaskkill().taskkill, listProcesses: listing(family), startedAt: Date.now(), warn: quiet });
      expect(quiet).not.toHaveBeenCalled();
      const loud = vi.fn();
      await endTree(tool, { platform: 'win32', grace: true, taskkill: fakeTaskkill().taskkill, listProcesses: listing([...toolOnly, { pid: 4700, ppid: tool, started: '' }]), startedAt: Date.now(), warn: loud });
      expect(String(loud.mock.calls[0]?.[0])).toContain('4700 (?)');
      const empty = vi.fn();
      await endTree(tool, { platform: 'win32', grace: true, taskkill: fakeTaskkill().taskkill, listProcesses: listing([...toolOnly, { pid: 4701, ppid: tool, started: '', name: '' }]), startedAt: Date.now(), warn: empty });
      expect(String(empty.mock.calls[0]?.[0])).toContain('4701 (?)');
      expect(String(empty.mock.calls[0]?.[0])).not.toContain('()');
    });

    /** The `CIM_UTC_TICKS` text of the native supervisor's reader, read from its source (the script is untyped JavaScript). */
    const supervisorsConversion = (): string => {
      const source = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'start.mjs'), 'utf8');
      const found = /export const CIM_UTC_TICKS = "([^"]+)";/.exec(source);
      if (found === null) throw new Error('scripts/start.mjs no longer exports CIM_UTC_TICKS as one string');
      return found[1]!;
    };

    it('reads creation times as UTC ticks from the raw CIM date, with the very conversion the native supervisor’s reader uses, so the two cannot disagree', () => {
      expect(WINDOWS_LISTING).toContain(supervisorsConversion());
      expect(CIM_UTC_TICKS).toBe(supervisorsConversion());
      expect(WINDOWS_LISTING).toContain('Get-WmiObject Win32_Process');
      expect(WINDOWS_LISTING).not.toContain('CreationDate.Ticks');
    });

    it('proves a tree by creation times as whole ticks (past 2^53, where a number would round)', () => {
      const big = 639_000_000_000_000_000n;
      const list: ListedProcess[] = [
        { pid: 2, ppid: 1, started: String(big) },
        { pid: 3, ppid: 2, started: String(big + 1n) },
        { pid: 4, ppid: 2, started: String(big - 1n) },
      ];
      expect(provenDescendants(list, { pid: 2, started: String(big) })).toEqual([3]);
    });

    it('keeps a child that began in the second pass of the repeated autumn hour, which a local reading would call older than its parent', () => {
      // 01:50 EDT (UTC-4) is 05:50 UTC; 01:10 EST (UTC-5), 25 real minutes later, is 06:10 UTC. As LOCAL ticks the child (01:10) is the older.
      const tick = (iso: string): string => String((BigInt(Date.parse(iso)) * 10_000n) + 621_355_968_000_000_000n);
      const list: ListedProcess[] = [
        { pid: 10, ppid: 1, started: tick('2026-11-01T05:50:00Z') },
        { pid: 11, ppid: 10, started: tick('2026-11-01T06:10:00Z') },
      ];
      expect(provenDescendants(list, { pid: 10, started: list[0]!.started })).toEqual([11]);
    });
  });

  describe.each(['linux', 'darwin'] as const)('on %s (POSIX), through injected signals', (platform) => {
    const tool = 5000;
    const child = 5001;
    const grandchild = 5002;
    const harness = () => {
      const sent: Array<[number, string]> = [];
      const waits: number[] = [];
      let reads = 0;
      setProcessTable({
        // The tool has one child; the second read (when SIGKILL is due) also sees a grandchild.
        proc: () => {
          reads += 1;
          const table = new Map([[child, tool]]);
          return reads === 1 ? table : table.set(grandchild, child);
        },
        ps: () => {
          throw new Error('ps ran');
        },
      });
      const opts: EndTreeOptions = {
        platform,
        grace: true,
        signalProcess: (pid, signal) => sent.push([pid, signal]),
        wait: async (ms) => {
          waits.push(ms);
        },
      };
      return { sent, waits, opts, reads: () => reads };
    };

    it('with grace: SIGTERM to the group and the descendants, 2 s, then SIGKILL again over a fresh snapshot', async () => {
      const h = harness();
      await endTree(tool, h.opts);
      expect(h.waits).toEqual([2000]);
      expect(h.reads()).toBe(2);
      expect(h.sent).toEqual([
        [-tool, 'SIGTERM'],
        [child, 'SIGTERM'],
        [-tool, 'SIGKILL'],
        [child, 'SIGKILL'],
        [grandchild, 'SIGKILL'],
      ]);
    });

    it('at SIGKILL signals an old pid only while the fresh table still shows it under the parent it had, or under init: a pid a stranger took is left alone (POSIX)', async () => {
      const sent: Array<[number, string]> = [];
      let reads = 0;
      const stranger = 5003;
      const orphan = 5004;
      setProcessTable({
        proc: () => {
          reads += 1;
          if (reads === 1) return new Map([[child, tool], [grandchild, child], [stranger, child], [orphan, child]]);
          // Later: the grandchild is gone, 5003 is another program (its parent is not the one it had), 5004 was adopted by init.
          return new Map([[child, tool], [stranger, 77], [orphan, 1]]);
        },
        ps: () => {
          throw new Error('ps ran');
        },
      });
      await endTree(tool, { platform, grace: true, signalProcess: (pid, signal) => sent.push([pid, signal]), wait: async () => undefined });
      const killed = sent.filter(([, signal]) => signal === 'SIGKILL').map(([pid]) => pid);
      expect(killed).toEqual([-tool, child, orphan]);
      expect(sent.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid)).toEqual([-tool, child, grandchild, stranger, orphan]);
    });

    it('without grace: one SIGKILL at once, no wait', async () => {
      const h = harness();
      await endTree(tool, { ...h.opts, grace: false });
      expect(h.waits).toEqual([]);
      expect(h.reads()).toBe(1);
      expect(h.sent).toEqual([
        [-tool, 'SIGKILL'],
        [child, 'SIGKILL'],
      ]);
    });

    it('sends no SIGKILL when the tool closed on its own during the grace (cancelled)', async () => {
      const h = harness();
      const cancel = new AbortController();
      await endTree(tool, {
        ...h.opts,
        cancel: cancel.signal,
        wait: async (ms) => {
          h.waits.push(ms);
          cancel.abort();
        },
      });
      expect(h.sent).toEqual([
        [-tool, 'SIGTERM'],
        [child, 'SIGTERM'],
      ]);
    });

    it('signals the pid itself when there is no such group, or hands it to the fallback', async () => {
      const sent: Array<[number, string]> = [];
      const noGroup = (pid: number, signal: string): void => {
        sent.push([pid, signal]);
        if (pid < 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      };
      setProcessTable({ proc: () => new Map(), ps: () => '' });
      await endTree(tool, { platform, grace: false, signalProcess: noGroup });
      expect(sent).toEqual([
        [-tool, 'SIGKILL'],
        [tool, 'SIGKILL'],
      ]);

      const viaFallback: string[] = [];
      sent.length = 0;
      await endTree(tool, { platform, grace: false, signalProcess: noGroup, fallback: (signal) => viaFallback.push(signal) });
      expect(sent).toEqual([[-tool, 'SIGKILL']]);
      expect(viaFallback).toEqual(['SIGKILL']);
    });

    it('does not throw for a process that is already gone', async () => {
      setProcessTable({ proc: () => new Map([[child, tool]]), ps: () => '' });
      const gone = (): void => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      };
      await expect(endTree(tool, { platform, grace: false, signalProcess: gone })).resolves.toBeUndefined();
    });
  });

  describe('on Linux a process is a pid and a start time', () => {
    const tool = 5000;
    const child = 5001;
    const grandchild = 5002;
    const stranger = 5003;
    const subreaper = 900; // a user's `systemd --user`: adopts orphans, is not pid 1

    /**
     * Runs the ladder over a /proc that answers twice (before SIGTERM, when the grace is up), with the start times a recorded pid has
     * in each phase (`starts[0]` before, `starts[1]` at the SIGKILL). A pid missing from a phase's map cannot be read (it is gone).
     */
    const ladder = async (tables: [Map<number, number>, Map<number, number>], starts: [Map<number, string>, Map<number, string>]) => {
      const sent: Array<[number, string]> = [];
      let reads = 0;
      let phase = 0;
      setProcessTable({
        proc: () => tables[Math.min(reads++, 1)],
        startOf: (pid) => starts[phase]!.get(pid),
        ps: () => {
          throw new Error('ps ran');
        },
      });
      await endTree(tool, {
        platform: 'linux',
        grace: true,
        signalProcess: (pid, signal) => sent.push([pid, signal]),
        wait: async () => {
          phase = 1;
        },
      });
      return { sent, killed: sent.filter(([, signal]) => signal === 'SIGKILL').map(([pid]) => pid) };
    };

    it('ends a grandchild whose parent died in the grace and which a process that is not pid 1 adopted: its start time is the same', async () => {
      const { killed } = await ladder(
        [new Map([[child, tool], [grandchild, child]]), new Map([[grandchild, subreaper]])],
        [new Map([[child, '100'], [grandchild, '200']]), new Map([[grandchild, '200']])],
      );
      expect(killed).toEqual([-tool, grandchild]);
    });

    it('does not signal a stranger that took a pid in the grace: the pid has another start time, whoever its parent is', async () => {
      const { killed, sent } = await ladder(
        [new Map([[child, tool], [stranger, child]]), new Map([[stranger, 77]])],
        [new Map([[child, '100'], [stranger, '300']]), new Map([[stranger, '999']])],
      );
      expect(sent.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid)).toEqual([-tool, child, stranger]);
      expect(killed).toEqual([-tool]);
      // The same pid under the same parent but with another start time is a stranger too.
      const sameParent = await ladder(
        [new Map([[child, tool], [stranger, child]]), new Map([[stranger, child]])],
        [new Map([[child, '100'], [stranger, '300']]), new Map([[stranger, '999']])],
      );
      expect(sameParent.killed).toEqual([-tool]);
    });

    it('skips a pid that vanished between the two reads, and one whose start time could not be read the first time, without an error', async () => {
      const { killed } = await ladder(
        [new Map([[child, tool], [grandchild, child], [stranger, child]]), new Map([[grandchild, subreaper], [stranger, subreaper]])],
        // the grandchild is gone at the second read; the stranger's start time was never read (it ended while the first table was taken);
        // the child is the same process still, so it is the one pid signalled again
        [new Map([[child, '100'], [grandchild, '200']]), new Map([[child, '100'], [stranger, '300']])],
      );
      expect(killed).toEqual([-tool, child]);
    });

    it('still ends what a surviving descendant started during the grace (found by the fresh table, not by a start time)', async () => {
      const later = 5004;
      const { killed } = await ladder(
        [new Map([[child, tool]]), new Map([[child, tool], [later, child]])],
        [new Map([[child, '100']]), new Map([[child, '100'], [later, '400']])],
      );
      expect(killed).toEqual([-tool, child, later]);
    });

    it('reads a start time after the last ")" of the line: a command name may hold spaces and parentheses', () => {
      const after = 'S 1 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 987654 1000 5 18446744073709551615';
      expect(startTimeOfStat(`4242 (sleep) ${after}`)).toBe('987654');
      expect(startTimeOfStat(`4242 (my (odd) tool) ${after}`)).toBe('987654');
      expect(startTimeOfStat(`4242 (a b) c) ${after}`)).toBe('987654');
      expect(startTimeOfStat(`4242 () ${after}`)).toBe('987654'); // an empty name
      expect(startTimeOfStat(`4242 (a) R 1 (b) ${after}`)).toBe('987654'); // a name that looks like the rest of the line: a) R 1 (b
      expect(startTimeOfStat(`4242 (x) S 1 2 3 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 12`)).toBe('12');
    });

    it('reads no start time from a line that is cut short or has none', () => {
      expect(startTimeOfStat('')).toBeUndefined();
      expect(startTimeOfStat('4242 (sleep) S 1 4242')).toBeUndefined();
      expect(startTimeOfStat('4242 sleep S 1')).toBeUndefined();
      expect(startTimeOfStat('4242 (x) S 1 2 3 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 not-a-number')).toBeUndefined();
    });

    it('keeps the parent guard where there is no /proc: the start times are never asked for, and the cases of the old guard hold', async () => {
      const sent: Array<[number, string]> = [];
      let reads = 0;
      const orphan = 5004;
      setProcessTable({
        proc: () => undefined,
        startOf: () => {
          throw new Error('a start time was asked for without /proc');
        },
        ps: () => {
          reads += 1;
          const text = reads === 1
            ? `${child} ${tool}\n${grandchild} ${child}\n${stranger} ${child}\n${orphan} ${child}\n`
            : `${child} ${tool}\n${stranger} 77\n${orphan} 1\n${grandchild} ${subreaper}\n`;
          return text;
        },
      });
      await endTree(tool, { platform: 'linux', grace: true, signalProcess: (pid, signal) => sent.push([pid, signal]), wait: async () => undefined });
      // the old guard: under its old parent, or under init; one adopted by a process that is not init is left, as before
      expect(sent.filter(([, signal]) => signal === 'SIGKILL').map(([pid]) => pid)).toEqual([-tool, child, orphan]);
    });
  });

  it('runTaskkill hands back the exit code and stderr of the program it ran, a failure to start as no code', async () => {
    expect(await runTaskkill(node, ['-e', '0'])).toEqual({ code: 0, stderr: '' });
    expect(await runTaskkill(node, ['-e', 'console.error("gone"); process.exit(128)'])).toMatchObject({ code: 128, stderr: expect.stringContaining('gone') });
    const missing = await runTaskkill(path.join(tmpdir(), 'aim-no-such-taskkill.exe'), []);
    expect(missing.code).toBeNull();
    expect(missing.stderr).toContain('ENOENT');
  }, 20_000);
});

describe('a timed-out run ends its whole tree', () => {
  it('arms endTree itself (grace, the host platform) and still reports a timeout with the old text and a null code', async () => {
    const seen: Array<[number, EndTreeOptions]> = [];
    setTreeEnd(async (pid, opts) => {
      seen.push([pid, opts]);
      // What taskkill /F does to the tool on Windows (exit code 1), and a signal does elsewhere.
      process.kill(pid, 'SIGKILL');
    });
    const err = (await run(node, ['-e', 'setTimeout(()=>{},10000)'], { timeoutMs: 300 }).catch((e: unknown) => e)) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.kind).toBe('timeout');
    expect(err.code).toBeNull();
    expect(err.message).toContain(`${node} -e setTimeout(()=>{},10000) timed out after 300ms`);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]).toBeGreaterThan(0);
    expect(seen[0]?.[1]).toMatchObject({ platform: currentPlatform(), grace: true });
  }, 20_000);

  it('does not call endTree for a run that finishes in time', async () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    expect((await run(node, ['-e', 'console.log(1)'], { timeoutMs: 20_000 })).code).toBe(0);
    expect(ended).not.toHaveBeenCalled();
  }, 15_000); // one cold Node start under the lane's load

  it('stream and an aborted run call it the same way', async () => {
    const platforms: string[] = [];
    setTreeEnd(async (pid, opts) => {
      platforms.push(`${opts.platform}:${opts.grace}`);
      process.kill(pid, 'SIGKILL');
    });
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-abort-'));
    const started = path.join(dir, 'started');
    const controller = new AbortController();
    const running = run(node, ['-e', `require('fs').writeFileSync(${JSON.stringify(started)}, '1'); setTimeout(()=>{},10000)`], { signal: controller.signal, timeoutMs: 60_000 });
    // Aborted before the tool started, nothing is started and nothing needs ending: wait for the tool to be there.
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 });
    controller.abort();
    expect(((await running.catch((e: unknown) => e)) as SysError).kind).toBe('aborted');
    await rm(dir, { recursive: true, force: true });
    const streamed = (await stream(node, ['-e', 'setTimeout(()=>{},10000)'], { timeoutMs: 300 }).catch((e: unknown) => e)) as SysError;
    expect(streamed.kind).toBe('timeout');
    const host = currentPlatform();
    expect(platforms).toEqual([`${host}:true`, `${host}:true`]);
  }, 20_000);
});

/**
 * The Windows twins of the real process-tree cases above: a Node parent that starts a Node grandchild; the tool and the grandchild are ended by pid (`taskkill /F`)
 * from the process list's proof. The POSIX cases run only off Windows and these only on it, so each machine runs one real set; the branch logic is covered on
 * both by the injected-runner tests of `endTree`.
 */
describe.skipIf(process.platform !== 'win32')('and what the tool started, on Windows (Windows only: taskkill and real process trees)', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const goneWithin = async (pid: number, tries = 150): Promise<boolean> => {
    if (!alive(pid)) return true;
    if (tries === 0) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return goneWithin(pid, tries - 1);
  };
  const started: number[] = [];
  afterEach(() => {
    for (const pid of started.splice(0)) {
      try {
        process.kill(pid);
      } catch {
        // already gone, as it should be
      }
    }
  });

  /** A Node parent that starts a Node grandchild, prints the grandchild's pid and waits. */
  const parent = [
    '-e',
    'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 30000)',
  ];

  it('turns the raw CIM date into UTC ticks with the offset it carries, so the repeated autumn hour keeps its order', async () => {
    // 01:50 on 1 Nov 2026 at UTC-4 (the first pass of the hour) and 01:10 at UTC-5 (the second, 25 real minutes later): 05:50 UTC and 06:10 UTC.
    const convert = async (raw: string): Promise<bigint> => {
      const { stdout } = await run(
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', `$s='${raw}'; ${CIM_UTC_TICKS}; $t`],
      );
      return BigInt(stdout.trim());
    };
    const first = await convert('20261101015000.000000-240');
    const second = await convert('20261101011000.000000-300');
    const epochTicks = (iso: string): bigint => BigInt(Date.parse(iso)) * 10_000n + 621_355_968_000_000_000n;
    expect(first).toBe(epochTicks('2026-11-01T05:50:00Z'));
    expect(second).toBe(epochTicks('2026-11-01T06:10:00Z'));
    expect(second).toBeGreaterThan(first);
    expect((await run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `$s=''; ${CIM_UTC_TICKS}; "[$t]"`])).stdout.trim()).toBe('[]');
  }, 20_000);

  it('reads the real process list with creation times, and proves a child of this process by them', async () => {
    const child = spawn(node, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    started.push(child.pid!);
    const list = await runWindowsListing(process.env);
    const me = list.find((p) => p.pid === process.pid);
    expect(me?.started).toMatch(/^\d+$/);
    expect(list.find((p) => p.pid === child.pid)?.ppid).toBe(process.pid);
    expect(provenDescendants(list, { pid: process.pid, started: me!.started })).toContain(child.pid);
    child.kill();
  }, 25_000); // a cold Node start and one PowerShell process list (up to 10 s) under the lane's load

  it('ends the grandchild of a streamed tool when the signal aborts', async () => {
    const controller = new AbortController();
    let grandchild = 0;
    const err = (await stream(node, parent, {
      signal: controller.signal,
      onStdoutLine: (line) => {
        grandchild = Number(line);
        started.push(grandchild);
        controller.abort();
      },
    }).catch((e: unknown) => e)) as SysError;
    expect(err.kind).toBe('aborted');
    expect(grandchild).toBeGreaterThan(1);
    expect(await goneWithin(grandchild)).toBe(true);
  }, 30_000); // two cold Node starts, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load

  it('ends the grandchild of a streamed tool when it times out', async () => {
    let grandchild = 0;
    const err = (await stream(node, parent, {
      timeoutMs: 3_000,
      onStdoutLine: (line) => {
        grandchild = Number(line);
        started.push(grandchild);
      },
    }).catch((e: unknown) => e)) as SysError;
    expect(err.kind).toBe('timeout');
    expect(err.message).toContain('timed out after 3000ms');
    expect(grandchild).toBeGreaterThan(1);
    expect(await goneWithin(grandchild)).toBe(true);
  }, 50_000); // two cold Node starts, the 3 s limit, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load

  /** `run` hands the output back only at the end, so the grandchild's pid goes through a file the parent writes. */
  const runWithPidFile = async (opts: Parameters<typeof run>[2], act: (pidFile: string, running: Promise<unknown>) => Promise<void>) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-run-tree-'));
    const pidFile = path.join(dir, 'pid');
    try {
      const script = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => {}, 30000)`;
      await act(pidFile, run(node, ['-e', script], opts));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it('ends the grandchild of a `run` tool when its signal aborts', async () => {
    const controller = new AbortController();
    await runWithPidFile({ signal: controller.signal }, async (pidFile, running) => {
      await vi.waitFor(() => expect(Number(readFileSync(pidFile, 'utf8'))).toBeGreaterThan(1), { timeout: 10_000 });
      const grandchild = Number(readFileSync(pidFile, 'utf8'));
      started.push(grandchild);
      controller.abort();
      expect(((await running.catch((e: unknown) => e)) as SysError).kind).toBe('aborted');
      expect(await goneWithin(grandchild)).toBe(true);
    });
  }, 30_000); // two cold Node starts, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load

  it('ends the grandchild of a `run` tool when the run times out, and reports a timeout', async () => {
    await runWithPidFile({ timeoutMs: 3_000 }, async (pidFile, running) => {
      const err = (await running.catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('timeout');
      expect(err.message).toContain('timed out after 3000ms');
      const grandchild = Number(readFileSync(pidFile, 'utf8'));
      started.push(grandchild);
      expect(grandchild).toBeGreaterThan(1);
      expect(await goneWithin(grandchild)).toBe(true);
    });
  }, 50_000); // two cold Node starts, the 3 s limit, then the kill (a PowerShell process list, up to 10 s, and taskkill) under the lane's load
});

describe.skipIf(process.platform === 'win32')('a timed-out run ends what the tool started, on POSIX (POSIX only: sh and process groups)', () => {
  it('ends a child the tool of a `run` started when the run times out', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-run-timeout-tree-'));
    const pidFile = path.join(dir, 'pid');
    try {
      const err = (await run('sh', ['-c', `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`], { timeoutMs: 3_000 }).catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('timeout');
      expect(err.message).toContain('timed out after 3000ms');
      const grandchild = Number(readFileSync(pidFile, 'utf8'));
      expect(grandchild).toBeGreaterThan(1);
      await vi.waitFor(
        () => {
          let up = true;
          try {
            process.kill(grandchild, 0);
          } catch {
            up = false;
          }
          expect(up).toBe(false);
        },
        { timeout: 5_000 },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('a tool that has already exited is never aimed at', () => {
  /** A stand-in child: a pid, whether it has exited, and stdio whose destroy is counted. */
  const standIn = (exit: { exitCode: number | null; signalCode: NodeJS.Signals | null }) => {
    const destroyed: string[] = [];
    const pipe = (name: string) => ({ destroy: () => destroyed.push(name) });
    const kills: string[] = [];
    const child = { pid: 4_100_003, ...exit, stdin: pipe('stdin'), stdout: pipe('stdout'), stderr: pipe('stderr'), kill: (signal: string) => kills.push(signal) };
    return { child: child as unknown as ChildProcess, destroyed, kills };
  };

  it.each([
    ['exit code', { exitCode: 0, signalCode: null }],
    ['signal', { exitCode: null, signalCode: 'SIGKILL' as const }],
  ])('on win32 it neither runs the killer nor signals a child that has exited (by %s); it closes stdio and says so', (_how, exit) => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    const { child, destroyed, kills } = standIn(exit);
    expect(treeKiller(child, true).start()).toBe(true);
    expect(ended).not.toHaveBeenCalled();
    expect(kills).toEqual([]);
    expect(destroyed.toSorted()).toEqual(['stderr', 'stdin', 'stdout']);
  });

  it('takes the creation bound right after the spawn and hands it to the killer as startedAt', () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    const { child } = standIn({ exitCode: null, signalCode: null });
    const before = Date.now();
    const killer = treeKiller(child, true);
    const after = Date.now();
    killer.start();
    const given = ended.mock.calls[0] as unknown as [number, EndTreeOptions];
    expect(given[1].startedAt).toBeGreaterThanOrEqual(before);
    expect(given[1].startedAt).toBeLessThanOrEqual(after);
  });

  it('keeps a note or a worker sink that throws from stopping the end: the other sink still gets the line (re-review 2)', () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    const { child } = standIn({ exitCode: null, signalCode: null });
    const worker: string[] = [];
    setKillNote((line) => worker.push(line));
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    treeKiller(child, true, () => {
      throw new Error('the job log is closed');
    }).start();
    const given = ended.mock.calls[0] as unknown as [number, EndTreeOptions];
    expect(() => given[1].warn?.('what was left running')).not.toThrow();
    expect(worker).toEqual(['what was left running']);
    setKillNote(null);
    stderr.mockRestore();
  });

  it('says in the log that what a tool left running may still run when the tool had already exited, on the paths that release it unsignalled', () => {
    setTreeEnd(vi.fn(async () => {}));
    setTreePlatform('win32');
    const { child } = standIn({ exitCode: 0, signalCode: null });
    const notes: string[] = [];
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    treeKiller(child, true, (line) => notes.push(line)).start();
    stderr.mockRestore();
    expect(notes).toEqual(['The tool had already ended when it was to be stopped: what it started may still be running.']);
  });

  it('hands the killer a warning that reaches the caller’s note as well as stderr, so a list that could not be read is in the job log', () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    const { child } = standIn({ exitCode: null, signalCode: null });
    const notes: string[] = [];
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    treeKiller(child, true, (line) => notes.push(line)).start();
    const given = ended.mock.calls[0] as unknown as [number, EndTreeOptions];
    given[1].warn?.('the process list could not be read');
    expect(notes).toEqual(['the process list could not be read']);
    expect(stderr).toHaveBeenCalledWith('the process list could not be read');
    stderr.mockRestore();
  });

  it('on win32 a child still running is handed to the killer with the fallback and a cancel, and its stdio is left alone', () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    const { child, destroyed } = standIn({ exitCode: null, signalCode: null });
    const killer = treeKiller(child, true);
    expect(killer.start()).toBe(false);
    expect(killer.start()).toBe(false);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ended).toHaveBeenCalledWith(4_100_003, expect.objectContaining({ platform: 'win32', grace: true }));
    expect(destroyed).toEqual([]);
  });

  it.each(['linux', 'darwin'] as const)('on %s a child that has exited and leads a process group (a stream) is still handed to the killer: the group of a live descendant cannot be recycled', (platform) => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform(platform);
    const { child, destroyed } = standIn({ exitCode: 0, signalCode: null });
    expect(treeKiller(child, true).start()).toBe(false);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(destroyed).toEqual([]);
  });

  it.each(['linux', 'darwin', 'win32'] as const)('on %s a child that has exited and leads no group (a run) is never signalled by its pid, on a timeout or an abort: its stdio is closed instead', (platform) => {
    setTreePlatform(platform);
    const signalled: unknown[][] = [];
    // The real tree killer is in place: anything it did to the pid would reach process.kill or taskkill.
    const spy = vi.spyOn(process, 'kill').mockImplementation((...args) => {
      signalled.push(args);
      return true;
    });
    try {
      for (const exit of [{ exitCode: 0, signalCode: null }, { exitCode: null, signalCode: 'SIGTERM' as const }]) {
        const { child, destroyed, kills } = standIn(exit);
        const killer = treeKiller(child, false);
        expect(killer.start()).toBe(true);
        expect(killer.start()).toBe(false); // once only: a timeout after an abort does nothing more
        expect(kills).toEqual([]);
        expect(destroyed.toSorted()).toEqual(['stderr', 'stdin', 'stdout']);
      }
    } finally {
      spy.mockRestore();
    }
    expect(signalled).toEqual([]);
  });

  it.each(['linux', 'darwin'] as const)('on %s a child that leads no group and is still running is handed to the killer as before', (platform) => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform(platform);
    const { child } = standIn({ exitCode: null, signalCode: null });
    expect(treeKiller(child, false).start()).toBe(false);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  /** A tool that starts a grandchild holding its stdout/stderr pipes, records the grandchild's pid in `pidFile` and exits at once. */
  const orphanMaker = (pidFile: string): string =>
    `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref()`;

  const withOrphan = async (act: (pidFile: string) => Promise<void>) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-orphan-'));
    const pidFile = path.join(dir, 'pid');
    try {
      await act(pidFile);
    } finally {
      try {
        process.kill(Number(readFileSync(pidFile, 'utf8')));
      } catch {
        // never started, or already gone
      }
      setTreePlatform(null);
      await rm(dir, { recursive: true, force: true });
    }
  };

  // A Node grandchild holds its parent's pipes open only off Windows (libuv does not hand them down there), so these real cases run there.
  it.skipIf(process.platform === 'win32')('on win32 a run whose tool exited (a grandchild holds the pipe) times out without taskkill, and is released (POSIX only: Windows hands a grandchild no pipes)', async () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    await withOrphan(async (pidFile) => {
      const err = (await run(node, ['-e', orphanMaker(pidFile)], { timeoutMs: 500 }).catch((e: unknown) => e)) as SysError;
      expect(err).toBeInstanceOf(SysError);
      expect(err.kind).toBe('timeout');
      expect(err.code).toBeNull();
      expect(err.message).toContain('timed out after 500ms');
      expect(ended).not.toHaveBeenCalled();
    });
  }, 20_000);

  it.skipIf(process.platform === 'win32')('on win32 an aborted run whose tool exited is released as aborted, again without taskkill (POSIX only: Windows hands a grandchild no pipes)', async () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    await withOrphan(async (pidFile) => {
      const controller = new AbortController();
      const running = run(node, ['-e', orphanMaker(pidFile)], { signal: controller.signal });
      await vi.waitFor(() => expect(Number(readFileSync(pidFile, 'utf8'))).toBeGreaterThan(1), { timeout: 10_000 });
      // The tool has exited by now or is about to; the abort must not reach its pid either way.
      await new Promise((resolve) => setTimeout(resolve, 500));
      controller.abort();
      const err = (await running.catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('aborted');
      expect(ended).not.toHaveBeenCalled();
    });
  }, 20_000);

  it.skipIf(process.platform === 'win32')('on win32 a stream whose tool exited times out released, without taskkill (POSIX only: Windows hands a grandchild no pipes)', async () => {
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    setTreePlatform('win32');
    await withOrphan(async (pidFile) => {
      const err = (await stream(node, ['-e', orphanMaker(pidFile)], { timeoutMs: 500 }).catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('timeout');
      expect(ended).not.toHaveBeenCalled();
    });
  }, 20_000);

  it.skipIf(process.platform === 'win32')('on POSIX a run whose tool exited is released by closing its pipes, not by signalling its pid (POSIX only: the pipe-holding grandchild)', async () => {
    setTreePlatform('linux');
    const ended = vi.fn(async () => {});
    setTreeEnd(ended);
    await withOrphan(async (pidFile) => {
      const err = (await run(node, ['-e', orphanMaker(pidFile)], { timeoutMs: 500 }).catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('timeout');
      expect(err.code).toBeNull();
      expect(ended).not.toHaveBeenCalled();
    });
  }, 20_000);

  it.skipIf(process.platform === 'win32')('on POSIX a stream whose tool exited is still handed to the killer: its group cannot be recycled while the grandchild lives (POSIX only: process groups)', async () => {
    setTreePlatform('linux');
    await withOrphan(async (pidFile) => {
      const ended = vi.fn(async () => {
        // Stand in for the group kill: the grandchild goes, the pipes close.
        process.kill(Number(readFileSync(pidFile, 'utf8')));
      });
      setTreeEnd(ended);
      const err = (await stream(node, ['-e', orphanMaker(pidFile)], { timeoutMs: 500 }).catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('timeout');
      expect(ended).toHaveBeenCalledTimes(1);
    });
  }, 20_000);
});

describe('a timed-out run with allowNonZero keeps the exit code of a tool that answered the kill itself', () => {
  /** A tool that waits for `stopFile` and then exits with `code`; the stand-in tree killer creates the file. */
  const waitsForStop = (stopFile: string, code: number): string[] => [
    '-e',
    `const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) process.exit(${code}); }, 20)`,
  ];
  const withStopFile = async (platform: 'linux' | 'win32', act: (stopFile: string) => Promise<void>) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-stop-'));
    try {
      setTreePlatform(platform);
      setTreeEnd(async () => {
        await writeFile(path.join(dir, 'stop'), 'x');
      });
      await act(path.join(dir, 'stop'));
    } finally {
      setTreePlatform(null);
      await rm(dir, { recursive: true, force: true });
    }
  };

  it('on POSIX (as execFile reports it: the tool\'s own code unless a signal ended it) it resolves with allowNonZero and rejects kind exit without', async () => {
    await withStopFile('linux', async (stopFile) => {
      const resolved = await run(node, waitsForStop(stopFile, 7), { timeoutMs: 300, allowNonZero: true });
      expect(resolved.code).toBe(7);
    });
    await withStopFile('linux', async (stopFile) => {
      const err = (await run(node, waitsForStop(stopFile, 7), { timeoutMs: 300 }).catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('exit');
      expect(err.code).toBe(7);
    });
  }, 20_000);

  it('on POSIX a tool that exits 0 on the kill resolves, as it did', async () => {
    await withStopFile('linux', async (stopFile) => {
      expect((await run(node, waitsForStop(stopFile, 0), { timeoutMs: 300 })).code).toBe(0);
    });
  }, 20_000);

  it('on win32 taskkill\'s exit code means nothing, so the same tool is a timeout with a null code', async () => {
    await withStopFile('win32', async (stopFile) => {
      const err = (await run(node, waitsForStop(stopFile, 1), { timeoutMs: 300, allowNonZero: true }).catch((e: unknown) => e)) as SysError;
      expect(err.kind).toBe('timeout');
      expect(err.code).toBeNull();
    });
  }, 20_000);
});

describe('tools resolve through the one resolver', () => {
  const resolverFor = (platform: 'linux' | 'win32', answer: Awaited<ReturnType<typeof resolveTool>>) => {
    const asked: string[] = [];
    setToolResolver({
      platform,
      resolve: (name) => {
        asked.push(name);
        return Promise.resolve(answer);
      },
      forget: () => undefined,
    });
    return asked;
  };
  const fakeNode = { name: 'faketool', path: node, via: 'tools' as const, runnable: true as const };
  const shim = { name: 'immich', path: 'C:\\npm\\immich.cmd', via: 'path' as const, runnable: false as const, reason: 'cmd-shim' as const };
  const REFUSAL =
    'immich was found at C:\\npm\\immich.cmd, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.';

  afterEach(() => {
    setToolResolver(null);
  });

  it.each(['linux', 'win32'] as const)('%s: run starts the resolved absolute path, and an error still names the tool as it was asked for', async (platform) => {
    const asked = resolverFor(platform, fakeNode);
    expect((await realRun('faketool', ['-e', 'console.log(7)'])).stdout).toBe('7\n');
    expect(asked).toEqual(['faketool']);
    const err = (await realRun('faketool', ['-e', 'process.exit(4)']).catch((e: unknown) => e)) as SysError;
    expect(err).toMatchObject({ cmd: 'faketool', code: 4, kind: 'exit' });
  }, 15_000); // two cold Node starts under the lane's load

  it('hands the tool the caller\'s argv untouched, whichever way it was found (an empty tools folder changes nothing but the program\'s spelling)', async () => {
    const args = ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a b', '--flag=1', ''];
    resolverFor('linux', fakeNode);
    const viaResolver = JSON.parse((await realRun('faketool', args)).stdout) as string[];
    const direct = JSON.parse((await realRun(node, args)).stdout) as string[];
    expect(viaResolver).toEqual(['a b', '--flag=1', '']);
    expect(viaResolver).toEqual(direct);
  }, 15_000); // two cold Node starts under the lane's load

  it.each(['linux', 'win32'] as const)('%s: stream starts the resolved absolute path', async (platform) => {
    resolverFor(platform, fakeNode);
    const out: string[] = [];
    await stream('faketool', ['-e', 'console.log("streamed")'], { onStdoutLine: (l) => out.push(l) });
    expect(out).toEqual(['streamed']);
  }, 15_000); // one cold Node start under the lane's load

  it('does not resolve a command given as a path', async () => {
    const asked = resolverFor('linux', undefined);
    expect((await realRun(node, ['-e', 'console.log(1)'])).code).toBe(0);
    await stream(node, ['-e', '0']);
    expect(asked).toEqual([]);
  }, 15_000); // two cold Node starts under the lane's load

  it('a tool that is nowhere keeps the old errors: a failed start for run, "<cmd> not found" for stream', async () => {
    resolverFor('linux', undefined);
    const ran = (await realRun('definitely-not-here', ['a']).catch((e: unknown) => e)) as SysError;
    expect(ran).toBeInstanceOf(SysError);
    expect(ran).toMatchObject({ cmd: 'definitely-not-here', kind: 'failed', code: null });
    expect(ran.message).toContain('definitely-not-here a failed');
    const streamed = (await stream('definitely-not-here', []).catch((e: unknown) => e)) as Error;
    expect(streamed).not.toBeInstanceOf(SysError);
    expect(streamed.message).toBe('definitely-not-here not found');
  });

  it('a tool the installer left out says so instead of "not found" (stream), and one the record does not name keeps "not found"', async () => {
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['ffmpeg', 'ffprobe']) });
    expect(((await stream('ffmpeg', []).catch((e: unknown) => e)) as Error).message).toBe('ffmpeg was left out when AIM was installed');
    expect(((await stream('ffprobe', []).catch((e: unknown) => e)) as Error).message).toBe('ffprobe was left out when AIM was installed (part of ffmpeg)');
    expect(((await stream('definitely-not-here', []).catch((e: unknown) => e)) as Error).message).toBe('definitely-not-here not found');
  });

  it.each(['linux', 'win32'] as const)('%s: a name the resolver does not find is never handed to the system by its bare name, even one the system could find', async (platform) => {
    // `node` is on this machine's PATH, so a bare-name spawn would run it; the resolver says it is nowhere, so nothing starts.
    resolverFor(platform, undefined);
    const ran = (await realRun('node', ['-e', 'console.log("started")']).catch((e: unknown) => e)) as SysError;
    expect(ran).toBeInstanceOf(SysError);
    expect(ran).toMatchObject({ cmd: 'node', args: ['-e', 'console.log("started")'], code: null, kind: 'failed', stderr: 'spawn node ENOENT' });
    expect(ran.message).toBe('node -e console.log("started") failed: spawn node ENOENT');
    const streamed = (await stream('node', ['-e', 'console.log("started")']).catch((e: unknown) => e)) as Error;
    expect(streamed.message).toBe('node not found');
  });

  it('with an empty tools folder the real resolver starts the PATH program with the caller\'s argv, and a missing name fails as it always did', async () => {
    const bin = await mkdtemp(path.join(tmpdir(), 'aim-bin-'));
    const empty = await mkdtemp(path.join(tmpdir(), 'aim-empty-tools-'));
    try {
      const tool = path.join(bin, process.platform === 'win32' ? 'aimtool.exe' : 'aimtool');
      // A copy of Node on Windows (a link needs rights), a link elsewhere.
      if (process.platform === 'win32') await copyFile(node, tool);
      else await symlink(node, tool);
      const platform = currentPlatform();
      setToolResolver(createToolResolver({ platform, env: { PATH: bin }, toolsDir: empty }));
      const args = ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a b', '--flag=1'];
      expect(JSON.parse((await realRun('aimtool', args)).stdout)).toEqual(['a b', '--flag=1']);
      const out: string[] = [];
      await stream('aimtool', args, { onStdoutLine: (l) => out.push(l) });
      expect(JSON.parse(out[0] ?? '[]')).toEqual(['a b', '--flag=1']);
      expect((await resolveTool('aimtool'))?.path).toBe(tool);
      const missing = (await realRun('nothing-here', ['x']).catch((e: unknown) => e)) as SysError;
      expect(missing).toMatchObject({ kind: 'failed', code: null, cmd: 'nothing-here' });
      expect(missing.message).toBe('nothing-here x failed: spawn nothing-here ENOENT');
    } finally {
      await rm(bin, { recursive: true, force: true });
      await rm(empty, { recursive: true, force: true });
    }
  }, 20_000);

  it('refuses a .cmd shim in run and stream, with the one message, and starts nothing', async () => {
    resolverFor('win32', shim);
    const ran = (await realRun('immich', ['upload']).catch((e: unknown) => e)) as SysError;
    expect(ran).toBeInstanceOf(SysError);
    expect(ran).toMatchObject({ cmd: 'immich', args: ['upload'], code: null, kind: 'failed' });
    expect(ran.message).toBe(REFUSAL);
    const streamed = (await stream('immich', ['upload']).catch((e: unknown) => e)) as SysError;
    expect(streamed).toBeInstanceOf(SysError);
    expect(streamed.message).toBe(REFUSAL);
  });

  it('refuses a path to a .cmd or .bat on Windows only', async () => {
    resolverFor('win32', undefined);
    const file = path.join(tmpdir(), 'aim-no-such-hook.cmd');
    const err = (await realRun(file, []).catch((e: unknown) => e)) as SysError;
    expect(err.message).toBe(`aim-no-such-hook.cmd was found at ${file}, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.`);
    resolverFor('linux', undefined);
    expect(((await realRun(file, []).catch((e: unknown) => e)) as SysError).message).not.toContain('AIM cannot run');
  });

  it('a signal that is already aborted resolves and starts nothing', async () => {
    const asked = resolverFor('linux', fakeNode);
    const err = (await realRun('faketool', [], { signal: AbortSignal.abort() }).catch((e: unknown) => e)) as SysError;
    expect(err.kind).toBe('aborted');
    expect(asked).toEqual([]);
  });

  it('a signal that aborts while the tool is being looked up starts nothing', async () => {
    const controller = new AbortController();
    setToolResolver({
      platform: 'linux',
      resolve: () => {
        controller.abort();
        return Promise.resolve(fakeNode);
      },
      forget: () => undefined,
    });
    expect(((await realRun('faketool', [], { signal: controller.signal }).catch((e: unknown) => e)) as SysError).kind).toBe('aborted');
    expect(((await stream('faketool', [], { signal: controller.signal }).catch((e: unknown) => e)) as SysError).kind).toBe('aborted');
  });

  describe('the run settings of a bundled program are the environment of its spawn only', () => {
    const lib = path.join(path.sep, 'fetched', 'hugin', 'usr', 'lib');
    const bin = path.join(path.sep, 'fetched', 'hugin', 'usr', 'bin');
    const withRun = { ...fakeNode, via: 'bundled' as const, run: { libraryPath: [lib], path: [bin] } };
    const SHOW = 'console.log(JSON.stringify([process.env.LD_LIBRARY_PATH ?? null, process.env.PATH ?? null]))';
    // Windows keeps the system's `Path`; unsetting it leaves the one PATH this case sets (an undefined value unsets the inherited key).
    const base = { Path: undefined, PATH: path.dirname(node), LD_LIBRARY_PATH: path.join(path.sep, 'system', 'lib') };
    const answers = (resolve: (name: string) => RunnableTool): void =>
      setToolResolver({ platform: 'linux', resolve: (name) => Promise.resolve(resolve(name)), forget: () => undefined });
    const seen = (stdout: string): [string | null, string | null] => JSON.parse(stdout) as [string | null, string | null];

    it('run: the tool\'s folders come before the caller\'s LD_LIBRARY_PATH and PATH, for that spawn; the worker\'s own environment is as it was, and another tool gets none', async () => {
      answers((name) => (name === 'nona' ? withRun : fakeNode));
      const before = { ld: process.env.LD_LIBRARY_PATH, path: process.env.PATH };
      const [ld, onPath] = seen((await realRun('nona', ['-e', SHOW], { env: base })).stdout);
      expect(ld).toBe([lib, base.LD_LIBRARY_PATH].join(path.delimiter));
      expect(onPath?.split(path.delimiter).slice(0, 2)).toEqual([bin, base.PATH]);
      expect(seen((await realRun('other', ['-e', SHOW], { env: base })).stdout)).toEqual([base.LD_LIBRARY_PATH, base.PATH]);
      expect({ ld: process.env.LD_LIBRARY_PATH, path: process.env.PATH }).toEqual(before);
    }, 15_000); // two cold Node starts under the lane's load

    it("run: a tool's env entries reach that spawn over the caller's, and never the worker's own environment or another tool", async () => {
      const camera = { ...fakeNode, via: 'bundled' as const, run: { env: { AIM_TEST_CAMLIBS: path.join(path.sep, 'fetched', 'gphoto2', 'camlibs') } } };
      answers((name) => (name === 'gphoto2' ? camera : fakeNode));
      const show = 'console.log(JSON.stringify([process.env.AIM_TEST_CAMLIBS ?? null, process.env.PATH ?? null]))';
      const stale = { ...base, AIM_TEST_CAMLIBS: 'the-callers-value' };
      expect(seen((await realRun('gphoto2', ['-e', show], { env: stale })).stdout)).toEqual([camera.run.env.AIM_TEST_CAMLIBS, base.PATH]);
      expect(seen((await realRun('other', ['-e', show], { env: stale })).stdout)[0]).toBe('the-callers-value');
      expect(process.env.AIM_TEST_CAMLIBS).toBeUndefined();
    }, 15_000); // two cold Node starts under the lane's load

    it('stream: the same, line by line', async () => {
      answers(() => withRun);
      const lines: string[] = [];
      await stream('nona', ['-e', SHOW], { env: base, onStdoutLine: (line) => lines.push(line) });
      expect(seen(lines.join('\n'))[0]).toBe([lib, base.LD_LIBRARY_PATH].join(path.delimiter));
    }, 15_000); // one cold Node start under the lane's load

    it('sets the variables when the caller has none, and a program without run settings gets the caller\'s environment as it was', async () => {
      answers((name) => (name === 'nona' ? withRun : fakeNode));
      const bare = { Path: undefined, PATH: path.dirname(node), LD_LIBRARY_PATH: undefined };
      expect(seen((await realRun('nona', ['-e', SHOW], { env: bare })).stdout)[0]).toBe(lib);
      expect(seen((await realRun('other', ['-e', SHOW], { env: bare })).stdout)[0]).toBeNull();
    }, 15_000); // two cold Node starts under the lane's load
  });

  it('commandExists: a name is found through the resolver (a shim is found, not run); a path is a file check', async () => {
    resolverFor('win32', shim);
    expect(await commandExists('immich')).toBe(true);
    resolverFor('linux', undefined);
    expect(await commandExists('immich')).toBe(false);
    expect(await commandExists(node)).toBe(true);
  });
});

describe('how a tool was ended reaches its caller, on every path', () => {
  /** A killer that says what a failed process list says, then really ends the child. */
  const sayingKiller = (): void => {
    setTreeEnd(async (_pid, opts) => {
      opts.warn?.('The process list could not be read: what it started may be left running.');
      opts.fallback?.('SIGKILL');
    });
  };
  afterEach(() => {
    setTreeEnd(null);
    setKillNote(null);
  });

  it('stream: a timeout hands the killer the caller’s note and the worker’s default one', async () => {
    sayingKiller();
    const notes: string[] = [];
    const worker: string[] = [];
    setKillNote((line) => worker.push(line));
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(stream(node, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 300, onNote: (line) => notes.push(line) })).rejects.toMatchObject({ kind: 'timeout' });
    stderr.mockRestore();
    expect(notes).toEqual(['The process list could not be read: what it started may be left running.']);
    expect(worker).toEqual(notes);
  }, 20_000);

  it('run: an abort does the same, and a caller with no note still reaches the worker’s log', async () => {
    sayingKiller();
    const notes: string[] = [];
    const worker: string[] = [];
    setKillNote((line) => worker.push(line));
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new AbortController();
    const withNote = run(node, ['-e', 'setTimeout(() => {}, 30000)'], { signal: controller.signal, onNote: (line) => notes.push(line) });
    setTimeout(() => controller.abort(), 200);
    await expect(withNote).rejects.toMatchObject({ kind: 'aborted' });
    await expect(run(node, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 300 })).rejects.toMatchObject({ kind: 'timeout' });
    stderr.mockRestore();
    expect(notes).toHaveLength(1);
    expect(worker).toHaveLength(2);
  }, 20_000);
});
