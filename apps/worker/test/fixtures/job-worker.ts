// A stand-in for the AIM worker in the job tests (win-helper.windows.test.ts): `node job-worker.ts <aim-helper.exe> [flags]`.
//   wait    do nothing until a line arrives on stdin (so a test can put this process in another helper's job first)
//   adopt   start the real helper through WinHelper and adopt this process, as app.ts does
// It then starts a child, cmd.exe, which starts a grandchild (node) with `start /b`; prints one JSON line { pid, child, grandchild }
// and idles. A line containing `stop` on stdin stops the helper in order (WinHelper.stop) and exits 0.
//
// Why cmd.exe: Node ends its own direct children (and their children, level by level) when it dies, because libuv puts each child in a
// job of its own. A program that is not Node does not, and a process libuv started lets ITS children go free (silent breakaway). So
// without the helper the grandchild outlives this worker when the worker is killed outright; that is the case the job exists for.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { WinHelper, spawnHelper } from '../../src/win-helper.ts';

const [exe, ...flags] = process.argv.slice(2);
if (exe === undefined) throw new Error('usage: job-worker.ts <aim-helper.exe> [wait] [adopt]');

const GRANDCHILD = 'setInterval(function(){},1000);console.log(process.pid)';
const CMD = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');

if (flags.includes('wait')) await new Promise<void>((resolve) => process.stdin.once('data', () => resolve()));

let helper: WinHelper | undefined;
if (flags.includes('adopt')) {
  helper = await WinHelper.start({
    path: exe,
    spawn: spawnHelper,
    log: (line) => console.error(line),
    onReady: async (send) => {
      await send('job.adopt', { pid: process.pid });
    },
  });
}

// cmd /s strips the outer quotes of the line it is given, which is what lets the inner ones stand.
const child = spawn(CMD, ['/d', '/s', '/c', `"start "" /b "${process.execPath}" -e "${GRANDCHILD}""`], {
  stdio: ['ignore', 'pipe', 'inherit'],
  windowsVerbatimArguments: true,
  windowsHide: true,
});
const grandchild = await new Promise<number>((resolve) => {
  child.stdout.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
});
console.log(JSON.stringify({ pid: process.pid, child: child.pid, grandchild }));

process.stdin.on('data', (chunk: Buffer) => {
  if (!chunk.toString().includes('stop')) return;
  void (helper?.stop() ?? Promise.resolve()).then(() => process.exit(0));
});
setInterval(() => {}, 1000);
