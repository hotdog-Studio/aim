// The real aim-helper.exe (Windows only; skipped with a reason elsewhere or without the in-box C# compiler). The exe is built once for
// this file through the product build script. Everything else about the client runs on the fake helper in win-helper.test.ts.
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildHelperExe, realHelperSkipReason } from '../test/helpers/win-helper-exe.ts';
import { WinHelper, spawnHelper } from './win-helper.ts';

const skip = realHelperSkipReason();
const JOB_WORKER = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'job-worker.ts');
const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const run = promisify(execFile);

let built: Awaited<ReturnType<typeof buildHelperExe>> | undefined;
let exe = '';

beforeAll(async () => {
  if (skip !== undefined) return;
  built = await buildHelperExe();
  exe = built.exe;
}, 60_000);

afterAll(async () => {
  await built?.remove();
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A raw conversation with the exe: a line in, the next line out, parsed. */
function rawHelper() {
  const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
  return {
    child,
    exited,
    async ask(line: string): Promise<Record<string, unknown>> {
      child.stdin.write(`${line}\n`);
      const next = await lines.next();
      return JSON.parse(next.value as string) as Record<string, unknown>;
    },
    async rawLine(line: string): Promise<string> {
      child.stdin.write(`${line}\n`);
      return (await lines.next()).value as string;
    },
  };
}

describe.skipIf(skip !== undefined)('the real aim-helper.exe (Windows only, with the in-box C# compiler)', { timeout: 30_000 }, () => {
  const helpers: WinHelper[] = [];
  const pids: number[] = [];
  const children: Array<ChildProcessByStdio<Writable, Readable, Readable>> = [];

  afterEach(async () => {
    for (const h of helpers.splice(0)) await h.stop().catch(() => {});
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    for (const c of children.splice(0)) c.kill();
  });

  async function startHelper(): Promise<WinHelper> {
    const h = await WinHelper.start({ path: exe, spawn: spawnHelper, log: () => {} });
    helpers.push(h);
    return h;
  }

  describe('the protocol', () => {
    it('answers hello with its version and its commands', async () => {
      const h = await startHelper();
      expect(h.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(h.has('job.adopt')).toBe(true);
      expect(h.has('job.release')).toBe(true);
      expect(h.has('nope')).toBe(false);
    });

    it('answers a malformed line with BAD_REQUEST and id null, and stays alive', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      for (const bad of ['{"id":1,', 'not json', '[1,2]', '"text"', '{"id":1}x', '{"id":"7","cmd":"hello"}', '{"cmd":"hello"}', '{"id":1.5,"cmd":"hello"}', '{"id":1,"cmd":"a\\qb"}']) {
        const reply = await raw.ask(bad);
        expect(reply, bad).toMatchObject({ id: null, ok: false, code: 'BAD_REQUEST' });
      }
      expect(await raw.ask('{"id":2,"cmd":"hello"}')).toMatchObject({ id: 2, ok: true });
    });

    it('answers a request without a cmd with BAD_REQUEST for its id', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      expect(await raw.ask('{"id":5}')).toMatchObject({ id: 5, ok: false, code: 'BAD_REQUEST' });
      expect(await raw.ask('{"id":6,"cmd":7}')).toMatchObject({ id: 6, ok: false, code: 'BAD_REQUEST' });
    });

    it('refuses a line nested deeper than it reads, without dying', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      const deep = `{"id":1,"cmd":"hello","x":${'['.repeat(200)}${']'.repeat(200)}}`;
      expect(await raw.ask(deep)).toMatchObject({ id: null, ok: false, code: 'BAD_REQUEST' });
      expect(await raw.ask('{"id":2,"cmd":"hello"}')).toMatchObject({ ok: true });
    });

    it('reads every escape and answers in ASCII that parses back to the same text', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      const cmd = 'caf\u00e9 \u{1f600} "q" \\ \n\t/ \u0001';
      // JSON.stringify writes the request as a client would; the helper echoes the name in its UNKNOWN_COMMAND message.
      const line = await raw.rawLine(JSON.stringify({ id: 3, cmd }));
      expect(line).toMatch(/^[\x20-\x7e]+$/);
      const reply = JSON.parse(line) as { id: number; code: string; message: string };
      expect(reply).toMatchObject({ id: 3, ok: false, code: 'UNKNOWN_COMMAND' });
      expect(reply.message).toBe(`unknown command: ${cmd}`);
      // Escaped forms a client may send: \u pairs, \/ and \b \f.
      const escaped = await raw.ask('{"id":4,"cmd":"\\u00e9\\ud83d\\ude00\\/\\b\\f"}');
      expect(escaped.message).toBe('unknown command: \u00e9\u{1f600}/\b\f');
    });

    it('reads large and negative whole numbers, fractions and exponents without losing the id', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      expect(await raw.ask('{"id":9007199254740991,"cmd":"hello"}')).toMatchObject({ id: 9007199254740991, ok: true });
      expect(await raw.ask('{"id":-4,"cmd":"hello","a":1.5e3,"b":[1,"x",true,false,null,{"c":2}]}')).toMatchObject({ id: -4, ok: true });
      expect(await raw.ask('{"id":99999999999999999999,"cmd":"hello"}')).toMatchObject({ id: null, code: 'BAD_REQUEST' });
    });

    it('skips blank lines and takes CRLF line endings', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      raw.child.stdin.write('\n   \n');
      expect(await raw.rawLine('{"id":1,"cmd":"hello"}\r')).toContain('"ok":true');
    });

    it('answers an unknown command with UNKNOWN_COMMAND', async () => {
      const h = await startHelper();
      await expect(h.request('volume.nope')).rejects.toMatchObject({ code: 'UNKNOWN_COMMAND' });
    });

    it('refuses job.adopt without a usable pid, and names a pid that does not exist NOT_FOUND', async () => {
      const h = await startHelper();
      for (const args of [{}, { pid: 0 }, { pid: -3 }, { pid: '12' }, { pid: 1.5 }, { pid: 4294967296 }]) {
        await expect(h.request('job.adopt', args), JSON.stringify(args)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      await expect(h.request('job.adopt', { pid: 4294967280 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('reports a process it may not touch as FAILED with the Win32 error number', async () => {
      const h = await startHelper();
      // pid 4 is the System process: opening it for termination is refused.
      await expect(h.request('job.adopt', { pid: 4 })).rejects.toMatchObject({ code: 'FAILED', message: expect.stringMatching(/Win32 error \d+/) });
    });

    it('exits 0 when its stdin closes', async () => {
      const raw = rawHelper();
      expect(await raw.ask('{"id":1,"cmd":"hello"}')).toMatchObject({ ok: true });
      raw.child.stdin.end();
      expect(await raw.exited).toBe(0);
    });

    it('answers in order when many requests arrive at once', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      const many = Array.from({ length: 50 }, (_, i) => JSON.stringify({ id: i + 1, cmd: 'hello' })).join('\n');
      raw.child.stdin.write(`${many}\n`);
      const rl = createInterface({ input: raw.child.stdout });
      const ids: number[] = [];
      for await (const line of rl) {
        ids.push((JSON.parse(line) as { id: number }).id);
        if (ids.length === 50) break;
      }
      expect(ids).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    });
  });

  describe('the job (review focus 3)', { timeout: 20_000 }, () => {
    /** Starts the stand-in worker, waits for its one line, and notes every pid for the clean-up. */
    async function startWorker(...flags: string[]) {
      const child = spawn(process.execPath, [JOB_WORKER, exe, ...flags], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
      children.push(child as never);
      const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
      const first = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      return {
        child,
        exited,
        async report(): Promise<{ pid: number; child: number; grandchild: number; helper?: number }> {
          const line = (await first.next()).value as string;
          const r = JSON.parse(line) as { pid: number; child: number; grandchild: number; helper?: number };
          pids.push(r.pid, r.child, r.grandchild);
          if (r.helper !== undefined) pids.push(r.helper);
          return r;
        },
      };
    }

    const gone = (...ids: number[]) => vi.waitFor(() => expect(ids.filter(isAlive)).toEqual([]), { timeout: 5000, interval: 100 });

    it('without the helper a killed worker leaves its grandchild running (the control)', async () => {
      const worker = await startWorker();
      const r = await worker.report();
      await run(taskkill, ['/F', '/PID', String(r.pid)]);
      await gone(r.pid);
      expect(isAlive(r.grandchild)).toBe(true);
    });

    it('a worker killed outright (taskkill /F, no /T) leaves nothing of its tree running within 5 s', async () => {
      const worker = await startWorker('adopt');
      const r = await worker.report();
      expect([r.pid, r.grandchild].every(isAlive)).toBe(true);
      await run(taskkill, ['/F', '/PID', String(r.pid)]);
      await gone(r.pid, r.grandchild);
    });

    it('adopts a process that is already in another helper job, with both helpers alive', async () => {
      // The outer helper is the supervisor's: it adopts the worker process before the worker adopts itself (nested jobs).
      const outer = rawHelper();
      children.push(outer.child as never);
      const worker = await startWorker('wait', 'adopt');
      expect(await outer.ask(JSON.stringify({ id: 1, cmd: 'job.adopt', pid: worker.child.pid }))).toMatchObject({ ok: true });
      worker.child.stdin.write('go\n');
      const r = await worker.report(); // its own adoption into the inner helper's job succeeded, or it would not report
      expect([r.pid, r.grandchild].every(isAlive)).toBe(true);
      // The outer helper goes away without releasing (the supervisor was killed): its job ends the worker, its helper and the grandchild.
      outer.child.stdin.end();
      await gone(r.pid, r.grandchild);
    });

    it('an orderly stop (job.release, then the helper exits) lets the worker exit with its own code', async () => {
      const worker = await startWorker('adopt');
      await worker.report();
      worker.child.stdin.write('stop 7\n');
      expect(await worker.exited).toBe(7);
    });

    it('job.release only lets go: the adopted process and its tree outlive the helper, and nothing is ended', async () => {
      const outer = rawHelper();
      children.push(outer.child as never);
      const worker = await startWorker('wait');
      expect(await outer.ask(JSON.stringify({ id: 1, cmd: 'job.adopt', pid: worker.child.pid }))).toMatchObject({ ok: true });
      worker.child.stdin.write('go\n');
      const r = await worker.report(); // the grandchild was started after the adoption: it is in the job
      expect(await outer.ask('{"id":2,"cmd":"job.release"}')).toEqual({ id: 2, ok: true });
      outer.child.stdin.end();
      expect(await outer.exited).toBe(0);
      // The helper is gone; the job's handle closed with it, and nothing in the job was ended.
      await delay(1000); // a real process: no event says "still running", so the kill, had there been one, gets a second
      expect([r.pid, r.grandchild].every(isAlive)).toBe(true);
      worker.child.stdin.write('stop 7\n');
      expect(await worker.exited).toBe(7);
    });

    it('without job.release the adopted process is ended when the helper exits (the control)', async () => {
      const outer = rawHelper();
      children.push(outer.child as never);
      const worker = await startWorker('wait');
      expect(await outer.ask(JSON.stringify({ id: 1, cmd: 'job.adopt', pid: worker.child.pid }))).toMatchObject({ ok: true });
      worker.child.stdin.write('go\n');
      const r = await worker.report();
      outer.child.stdin.end();
      await gone(r.pid, r.grandchild);
    });

    it('job.release is accepted without a job, with no arguments', async () => {
      const raw = rawHelper();
      children.push(raw.child as never);
      expect(await raw.ask('{"id":1,"cmd":"job.release"}')).toEqual({ id: 1, ok: true });
    });

    it('a helper that is killed outright ends the worker it holds and everything under it within 5 s (a death is a hard end)', async () => {
      const worker = await startWorker('adopt');
      const r = await worker.report();
      expect(r.helper).toBeGreaterThan(0);
      await run(taskkill, ['/F', '/PID', String(r.helper)]);
      await gone(r.pid, r.grandchild);
    });

    it('lets two helpers each hold a job for different processes', async () => {
      const a = await startHelper();
      const b = await startHelper();
      const w1 = await startWorker();
      const w2 = await startWorker();
      const [r1, r2] = await Promise.all([w1.report(), w2.report()]);
      await a.request('job.adopt', { pid: r1.pid });
      await b.request('job.adopt', { pid: r2.pid });
      // Adopting the same process twice is accepted.
      await a.request('job.adopt', { pid: r1.pid });
      await run(taskkill, ['/F', '/PID', String(r1.pid)]);
      expect(isAlive(r2.pid)).toBe(true);
    });
  });
});
