import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'ipc-parent.ts');

interface Held {
  open: Array<[string, string | null]>;
  channel: string;
  send?: string;
  env?: string | null;
}

/** Runs the fixture with the supervisor's own worker stdio and reads what it and the tool it started hold open. */
function holdings(): Promise<{ parent: Held; tool: Held }> {
  return new Promise((resolve, reject) => {
    // The supervisor starts the worker with an IPC channel as its fourth stdio entry (scripts/start.mjs `childStdio`); the other three only carry what the test reads.
    const child = spawn(process.execPath, [FIXTURE], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`the fixture exited ${code}: ${err}`));
      else resolve(JSON.parse(out.trim()) as { parent: Held; tool: Held });
    });
  });
}

const sockets = (held: Held): string[] => held.open.flatMap(([fd, target]) => (target?.startsWith('socket:') === true ? [`${fd} -> ${target}`] : []));

// The worker's channel to the supervisor (D154) is a socket Node keeps open in the worker. A tool the worker starts must not inherit it: it would keep the
// channel open after the worker ended and could write to it. Linux only: the descriptors are read from /proc/self/fd.
// The Windows side is not tested here: Node's own documentation gives a child only the handles named in its `stdio`, and libuv's spawn on Windows hands the child exactly that table.
describe('a tool the worker starts does not inherit the channel to the supervisor', () => {
  it.skipIf(process.platform === 'win32')(
    'holds no socket and no channel of its own, while the worker holds the channel (POSIX only: reads /proc/self/fd; Windows has no /proc)',
    async () => {
      const { parent, tool } = await holdings();
      // The method sees the channel where there is one: the stand-in worker holds it as a socket.
      expect(parent.channel).toBe('object');
      expect(sockets(parent).length).toBeGreaterThanOrEqual(1);
      // The tool holds none of it.
      expect(sockets(tool)).toEqual([]);
      expect(tool).toMatchObject({ channel: 'undefined', send: 'undefined', env: null });
    },
    30_000,
  );
});
