import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// The real start, on Linux. A child of this test holds two sockets at 3 and 9 without close-on-exec, as AIM holds the AppImage runtime's keepalive read end and its
// mount folder. It starts a grandchild the way electron-updater's AppImage install does (a stand-in with `BaseUpdater.spawnLog`'s own spawn call: stdio "ignore", the
// environment, detached), once as it is and once through `startWithoutInherited`, and the grandchild writes what its own /proc/self/fd holds.
const MODULE = pathToFileURL(path.join(import.meta.dirname, 'update-spawn.ts')).href;

/**
 * The child: its own links of 3 and 9 on stdout, then the grandchild's start; `clean` says whether the start goes through `startWithoutInherited`.
 * A program run with `-e` has its first argument at `process.argv[1]`.
 */
const CHILD = `
import { spawn } from 'node:child_process';
import { readlinkSync } from 'node:fs';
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
if (mode === 'clean') startWithoutInherited(updater, nodeCleanStart((line) => process.stderr.write(line + '\\n')));
const GRANDCHILD = "const fs = require('node:fs'); const links = {}; for (const fd of fs.readdirSync('/proc/self/fd')) { try { links[fd] = fs.readlinkSync('/proc/self/fd/' + fd); } catch {} } fs.writeFileSync(process.argv[1] + '.part', JSON.stringify(links)); fs.renameSync(process.argv[1] + '.part', process.argv[1]);";
process.stdout.write(JSON.stringify({ 3: readlinkSync('/proc/self/fd/3'), 9: readlinkSync('/proc/self/fd/9') }));
await updater.spawnLog(process.execPath, ['-e', GRANDCHILD, out], { ...process.env, APPIMAGE_SILENT_INSTALL: 'true' });
`;

/** How long the test waits for the grandchild's file; each case's own bound is longer. */
const WAIT_MS = 10_000;
const CASE_MS = 20_000;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Runs the child in `mode`: its own links of 3 and 9, what it said on stderr, and the grandchild's links. */
async function run(mode: 'plain' | 'clean'): Promise<{ own: Record<string, string>; said: string; theirs: Record<string, string> }> {
  const folder = mkdtempSync(path.join(tmpdir(), 'aim-update-spawn-'));
  folders.push(folder);
  const out = path.join(folder, 'links.json');
  // 3 and 9 are sockets the child inherits without close-on-exec (Node gives a child's extra stdio places that way).
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, mode, out], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'pipe'] });
  let own = '';
  let said = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    own += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    said += chunk.toString('utf8');
  });
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  expect(code, said).toBe(0);
  const until = Date.now() + WAIT_MS;
  while (!existsSync(out) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  expect(existsSync(out), 'the grandchild wrote its links').toBe(true);
  return { own: JSON.parse(own) as Record<string, string>, said, theirs: JSON.parse(readFileSync(out, 'utf8')) as Record<string, string> };
}

describe.skipIf(process.platform !== 'linux')('the new AppImage\'s start, for real (Linux only: /proc/self/fd and descriptors inherited without close-on-exec)', () => {
  it('as electron-updater starts it, the grandchild holds the child\'s sockets (what kept the old AppImage mounted)', async () => {
    const { own, theirs } = await run('plain');
    expect(own['3']).toMatch(/^socket:\[\d+\]$/);
    expect(theirs['3']).toBe(own['3']);
    expect(theirs['9']).toBe(own['9']);
  }, CASE_MS);

  it('through startWithoutInherited, the grandchild holds /dev/null at 3 and 9 and none of the child\'s sockets; 0-2 are /dev/null as before', async () => {
    const { own, said, theirs } = await run('clean');
    expect(theirs['3']).toBe('/dev/null');
    expect(theirs['9']).toBe('/dev/null');
    expect(Object.values(theirs)).not.toContain(own['3']);
    expect(Object.values(theirs)).not.toContain(own['9']);
    expect([theirs['0'], theirs['1'], theirs['2']]).toEqual(['/dev/null', '/dev/null', '/dev/null']);
    // (the child may hold more that it inherited from this test's own process; 3 and 9 are among them)
    const listed = /aim: update: the new AppImage gets \/dev\/null in place of this AIM's descriptors ([\d, ]+), so it does not keep this AppImage mounted/.exec(said)?.[1].split(', ').map(Number);
    expect(listed, said).toEqual(expect.arrayContaining([3, 9]));
  }, CASE_MS);
});
