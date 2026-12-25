import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

// The real start, on Linux. A child of this test holds two sockets without close-on-exec, as AIM holds the AppImage runtime's keepalive read end and its mount folder
// (the runtime's own numbers are high: the mount folder is at 1023). It starts a grandchild the way electron-updater's AppImage install does (a stand-in with
// `BaseUpdater.spawnLog`'s own spawn call: stdio "ignore", the environment, detached), once as it is and once through `startWithoutInherited`, and the grandchild writes
// what its own /proc/self/fd holds.
//
// Why the sockets are at 64 and 1023 and descriptor 16 is closed: a plain Node program marks the descriptors 0 to 15 close-on-exec when it starts (libuv's
// `uv_disable_stdio_inheritance`, which goes on above 15 only while the descriptors are open), so sockets at 3 and 9 are already closed on exec before this test's code runs
// and the start would find nothing to replace. Electron's main process does not do that, so in AIM the runtime's descriptors stay inheritable. Holding the sockets above 15, with 16
// closed, leaves them as they came. The child checks that before it starts anything, so the case cannot pass for nothing if a later Node marks them too.
const HELD = [64, 1023];
const MODULE = pathToFileURL(path.join(import.meta.dirname, 'update-spawn.ts')).href;

/**
 * The child: its own links of the held descriptors on stdout, then the grandchild's start; `clean` says whether the start goes through `startWithoutInherited`.
 * A program run with `-e` has its first argument at `process.argv[1]`.
 */
const CHILD = `
import { spawn } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { nodeCleanStart, startWithoutInherited } from ${JSON.stringify(MODULE)};
const [mode, out] = process.argv.slice(1);
const updater = {
  spawnLog(cmd, args = [], env = undefined, stdio = 'ignore') {
    return new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { stdio, env, detached: true });
      p.on('error', reject);
      p.unref();
      if (p.pid !== undefined) resolve(true);
    });
  },
};
const HELD = ${JSON.stringify(HELD)};
for (const fd of HELD) {
  const flags = Number.parseInt(/^flags:\\s*([0-7]+)/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1] ?? 'x', 8);
  if (Number.isNaN(flags) || (flags & 0o2000000) !== 0) throw new Error('descriptor ' + fd + ' is not inheritable before anything is started (flags ' + flags.toString(8) + ')');
}
if (mode === 'clean') startWithoutInherited(updater, nodeCleanStart((line) => process.stderr.write(line + '\\n')));
const GRANDCHILD = "const fs = require('node:fs'); const links = {}; for (const fd of fs.readdirSync('/proc/self/fd')) { try { links[fd] = fs.readlinkSync('/proc/self/fd/' + fd); } catch {} } fs.writeFileSync(process.argv[1] + '.part', JSON.stringify(links)); fs.renameSync(process.argv[1] + '.part', process.argv[1]);";
process.stdout.write(JSON.stringify(Object.fromEntries(HELD.map((fd) => [fd, readlinkSync('/proc/self/fd/' + fd)]))));
await updater.spawnLog(process.execPath, ['-e', GRANDCHILD, out], { ...process.env, APPIMAGE_SILENT_INSTALL: 'true' });
`;

/** The soft limit of open files in the text of `/proc/<pid>/limits` (Infinity for "unlimited"), or undefined when the text has no such line. */
function openFilesLimit(limits: string): number | undefined {
  const soft = /^Max open files\s+(\S+)/m.exec(limits)?.[1];
  if (soft === undefined) return undefined;
  return soft === 'unlimited' ? Number.POSITIVE_INFINITY : Number(soft);
}

/** What is wrong with the soft limit of open files in that text for the real cases: it must be above the highest descriptor the child holds plus one; undefined when it is enough or cannot be read. */
function limitProblem(limits: string): string | undefined {
  const needed = Math.max(...HELD) + 2;
  const limit = openFilesLimit(limits);
  if (limit === undefined || Number.isNaN(limit) || limit >= needed) return undefined;
  return `the soft limit of open files is ${limit}, and the real cases need more than ${needed - 1}: the start copies a descriptor at ${needed - 1} when the child holds one at ${needed - 2}`;
}

/** How long the test waits for the grandchild's file; each case's own bound is longer. */
const WAIT_MS = 10_000;
const CASE_MS = 20_000;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Runs the child in `mode`: its own links of the held descriptors, what it said on stderr, and the grandchild's links. */
async function run(mode: 'plain' | 'clean'): Promise<{ own: Record<string, string>; said: string; theirs: Record<string, string> }> {
  const folder = mkdtempSync(path.join(tmpdir(), 'aim-update-spawn-'));
  folders.push(folder);
  const out = path.join(folder, 'links.json');
  // The held descriptors are sockets the child inherits without close-on-exec (Node gives a child's extra stdio places that way); the places between are left closed.
  const stdio: ('ignore' | 'pipe')[] = Array.from({ length: Math.max(...HELD) + 1 }, () => 'ignore');
  stdio[1] = 'pipe';
  stdio[2] = 'pipe';
  for (const fd of HELD) stdio[fd] = 'pipe';
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, mode, out], { stdio });
  let own = '';
  let said = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    own += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    said += chunk.toString('utf8');
  });
  // The wait for the child's end has a bound of its own: a child that hangs is killed and named, and does not outlive the case.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<'hung'>((resolve) => {
    timer = setTimeout(() => resolve('hung'), WAIT_MS);
  });
  const code = await Promise.race([new Promise<number | null>((resolve) => child.on('close', resolve)), hung]);
  clearTimeout(timer);
  if (code === 'hung') {
    child.kill('SIGKILL');
    throw new Error(`the child did not end within ${WAIT_MS} ms: ${said}`);
  }
  expect(code, said).toBe(0);
  const until = Date.now() + WAIT_MS;
  while (!existsSync(out) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  expect(existsSync(out), 'the grandchild wrote its links').toBe(true);
  return { own: JSON.parse(own) as Record<string, string>, said, theirs: JSON.parse(readFileSync(out, 'utf8')) as Record<string, string> };
}

describe('the limit of open files the real cases need', () => {
  const LIMITS = (soft: string, hard = 'unlimited') => `Limit                     Soft Limit           Hard Limit           Units     \nMax cpu time              unlimited            unlimited            seconds   \nMax open files            ${soft.padEnd(20)} ${hard.padEnd(20)} files     \nMax locked memory         8388608              8388608              bytes     \n`;

  it('reads the soft limit of a /proc/<pid>/limits text, "unlimited" as no limit, and nothing from a text that has no such line', () => {
    expect(openFilesLimit(LIMITS('1024'))).toBe(1024);
    expect(openFilesLimit(LIMITS('1048576', '1048576'))).toBe(1_048_576);
    expect(openFilesLimit(LIMITS('unlimited'))).toBe(Number.POSITIVE_INFINITY);
    expect(openFilesLimit('Limit Soft Limit\n')).toBeUndefined();
  });

  it('says what is wrong with a limit that is too low, and nothing about one that is enough', () => {
    expect(limitProblem(LIMITS('1024'))).toMatch(/the soft limit of open files is 1024, and the real cases need more than 1024: the start copies a descriptor at 1024 when the child holds one at 1023/);
    expect(limitProblem(LIMITS('1025'))).toBeUndefined();
    expect(limitProblem(LIMITS('unlimited'))).toBeUndefined();
    expect(limitProblem('nothing here')).toBeUndefined();
  });
});

describe.skipIf(process.platform !== 'linux')('the new AppImage\'s start, for real (Linux only: /proc/self/fd and descriptors inherited without close-on-exec)', () => {
  // The child holds a descriptor at 1023, so the spawn of this test has a stdio array of 1024 places, and libuv then copies a descriptor it needs above the array (at 1024, `F_DUPFD_CLOEXEC`).
  // That needs this process's soft limit of open files above 1024. Node raises its soft limit to the hard limit when it starts, so it is so wherever the hard limit is high; a lane with a low hard limit
  // fails here with this reason, and not with a spawn error.
  beforeAll(() => {
    const problem = limitProblem(readFileSync('/proc/self/limits', 'utf8'));
    if (problem !== undefined) throw new Error(problem);
  });

  it('as electron-updater starts it, the grandchild holds the child\'s sockets (what kept the old AppImage mounted)', async () => {
    const { own, theirs } = await run('plain');
    for (const fd of HELD) {
      expect(own[String(fd)]).toMatch(/^socket:\[\d+\]$/);
      expect(theirs[String(fd)]).toBe(own[String(fd)]);
    }
  }, CASE_MS);

  it('through startWithoutInherited, the grandchild holds /dev/null where the child held its sockets, and none of them; 0-2 are /dev/null as before', async () => {
    const { own, said, theirs } = await run('clean');
    for (const fd of HELD) {
      expect(theirs[String(fd)]).toBe('/dev/null');
      expect(Object.values(theirs)).not.toContain(own[String(fd)]);
    }
    expect([theirs['0'], theirs['1'], theirs['2']]).toEqual(['/dev/null', '/dev/null', '/dev/null']);
    // (the child may hold more that it inherited from this test's own process; the held ones are among them)
    const listed = /aim: update: the new AppImage gets \/dev\/null in place of this AIM's descriptors ([\d, ]+), so it does not keep this AppImage mounted/.exec(said)?.[1].split(', ').map(Number);
    expect(listed, said).toEqual(expect.arrayContaining(HELD));
  }, CASE_MS);
});
