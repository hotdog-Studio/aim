// The red of 2026-11-25 with REAL processes: the real supervisor (scripts/start.mjs, under the parent link) of a start, a web stand-in that answers its health route at once and a worker
// stand-in that is refused the config folder ("AIM is already running", exit code 3) only after a delay. The delay is the seam: on a slow PC the previous run's worker stops late and the new
// worker reaches the lock check late, while the new web is long healthy. The shell, the supervisor, the pipe and the exit codes are real; the window, the proof and the lock's reader are the
// fakes of shell-harness.ts (the previous run's worker still holds the folder: its lock keeps its token). Nothing listens but 127.0.0.1.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from './server.ts';
import type { ServerDeps, SpawnFn } from './server.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { PREVIOUS_RUN_DETAIL, STARTING_HEADING, UNEXPECTED_EXIT_HEADING } from './texts.ts';
import { flush, harness } from '../test/shell-harness.ts';
import type { PortHolders } from './port-holder.ts';

const START = fileURLToPath(new URL('../../../scripts/start.mjs', import.meta.url));

/** A web that answers `/api/health` 200 on its port at once, as the real web does once the database is migrated. */
const WEB = `
import http from 'node:http';
http.createServer((req, res) => { res.statusCode = req.url?.startsWith('/api/health') ? 200 : 404; res.end('{}'); }).listen(Number(process.env.PORT), '127.0.0.1');
setInterval(() => undefined, 1000);
`;

/** A worker that is refused the folder after \`R2_REFUSE_AFTER_MS\`: it says what the real one says and exits with the code the real one exits with (3). */
const WORKER = `
setTimeout(() => {
  console.error('AIM is already running on this config folder (process 10460)');
  process.exit(3);
}, Number(process.env.R2_REFUSE_AFTER_MS));
`;

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
});

/** Two ports nothing listens on, found on the loopback address. */
async function freePair(): Promise<[number, number]> {
  const one = async (): Promise<number> =>
    new Promise((resolve, reject) => {
      const server = net.createServer();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as net.AddressInfo;
        server.close(() => resolve(port));
      });
    });
  return [await one(), await one()];
}

describe('a web healthy before its worker is refused the config folder, with the real supervisor', () => {
  it('does not go to running and say "AIM stopped unexpectedly (exit code 3)": it waits for the previous run, on the starting page', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-r2-'));
    folders.push(dir);
    await writeFile(path.join(dir, 'web.mjs'), WEB);
    await writeFile(path.join(dir, 'worker.mjs'), WORKER);
    const [webPort, workerPort] = await freePair();
    const commands = [
      [process.execPath, path.join(dir, 'worker.mjs')],
      [process.execPath, path.join(dir, 'web.mjs')],
    ];
    // The supervisor the shell starts is the real one, with the two stand-ins as its children; a refusal of the folder comes 2.5 s after the web is healthy.
    const spawn: SpawnFn = (_file, _args, options) =>
      nodeSpawn(process.execPath, [START], { ...options, cwd: dir, env: { ...options.env, AIM_START_CMDS: JSON.stringify(commands), AIM_CONFIG_DIR: dir, R2_REFUSE_AFTER_MS: '2500', AIM_LOG_FILE: path.join(dir, 'aim.log') } });
    const holders: PortHolders = {
      find: () => Promise.resolve([]),
      looksOwn: () => false,
      ofThisInstall: () => false,
      lockHeld: () => Promise.resolve(true),
      end: () => Promise.resolve(false),
    };
    const h = harness({ saved: { ...DEFAULT_SETTINGS, webPort, workerPort }, portHolders: holders, lockToken: () => Promise.resolve('previous-runs-token') });
    h.startServer.mockImplementation((deps: ServerDeps) => startServer({ ...deps, spawn, fetch: (url, init) => fetch(url, init), clock: { sleep: (ms, signal) => sleep(ms, undefined, { signal }) } }));
    h.deps.clock.sleep = (ms: number, signal?: AbortSignal) => sleep(ms, undefined, { signal });
    void h.shell.start();
    // The web is healthy and proven long before the 2.5 s are up: the window must NOT be taken to running meanwhile.
    await sleep(1500);
    expect(h.shell.state()).toBe('starting');
    expect(h.window.secure).not.toHaveBeenCalled();
    // The refusal arrives, and the shell is waiting for the previous run, on the starting page, with no failure shown.
    await sleep(3000);
    await flush();
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STARTING_HEADING, PREVIOUS_RUN_DETAIL);
    expect(h.shell.state()).toBe('starting');
    h.shell.requestStop();
    await flush();
    expect(h.window.showStatus).not.toHaveBeenCalledWith(UNEXPECTED_EXIT_HEADING, expect.anything());
  }, 30_000);
});
