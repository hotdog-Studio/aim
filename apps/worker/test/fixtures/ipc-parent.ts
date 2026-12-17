// A stand-in for the AIM worker in sys-ipc.test.ts: `node ipc-parent.ts`, started with the supervisor's worker stdio (an IPC channel as the fourth entry).
// It starts a tool through the worker's own `run` (apps/worker/src/sys.ts, the path every tool takes: execFile) and prints one JSON line:
// { parent: <what this process holds open>, tool: <what the tool held open, and whether it had a channel> }. Linux only: it reads /proc/self/fd.
import { readdirSync, readlinkSync } from 'node:fs';
import { run } from '../../src/sys.ts';

/** `fd -> target` of every descriptor the process holds, the one that lists the folder aside. */
const LISTING = `
const { readdirSync, readlinkSync } = require('node:fs');
const open = readdirSync('/proc/self/fd').map((fd) => { try { return [fd, readlinkSync('/proc/self/fd/' + fd)]; } catch { return [fd, null]; } });
process.stdout.write(JSON.stringify({ open, channel: typeof process.channel, send: typeof process.send, env: process.env.NODE_CHANNEL_FD ?? null }));
`;

const own = readdirSync('/proc/self/fd').flatMap((fd) => {
  try {
    return [[fd, readlinkSync(`/proc/self/fd/${fd}`)]];
  } catch {
    return [];
  }
});
const { stdout } = await run(process.execPath, ['-e', LISTING]);
process.stdout.write(`${JSON.stringify({ parent: { open: own, channel: typeof process.channel }, tool: JSON.parse(stdout) })}\n`);
process.exit(0);
