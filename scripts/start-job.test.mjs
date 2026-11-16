// The supervisor and the Windows job (Task 189, design 5.4 "Hard ends"; review focus 3 of Sprint 18): with the REAL aim-helper.exe beside
// start.mjs, the supervisor puts itself in the helper's kill-on-close job before it starts the worker and the web, so a supervisor
// killed outright (Task Manager, `taskkill /F` without /T) leaves nothing running, and an orderly stop still ends with exit 0 (the
// supervisor sends `job.release` before it lets the helper go). This is the one real Windows test of the supervisor's helper client; its
// logic is tested with the fake helper on every platform in scripts/start-stop.test.mjs. It builds the exe once through the product script
// into a temp folder and copies start.mjs beside it, which is also how the build folder lays them out. Skips off Windows and without the
// C# compiler. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { knownAliveWhenWritten, stillOurs } from './test-processes.mjs';

const run = promisify(execFile);
const BUILD = join(import.meta.dirname, 'build-win-helper.mjs');
const START = join(import.meta.dirname, 'start.mjs');
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const TASKKILL = join(SYSTEM_ROOT, 'System32', 'taskkill.exe');
const CSC = join(process.env.WINDIR || SYSTEM_ROOT, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const SKIP = process.platform !== 'win32' ? 'Windows only: the kill-on-close job is a Windows object' : !existsSync(CSC) && `no C# compiler at ${CSC}`;

// The worker stand-in: starts a grandchild through cmd.exe (`start /b`), the way a tool that is not Node starts its helpers, and Node
// does not end it when this process dies (libuv ends only direct children), so only the job can. Writes `{ pid, grandchild }` to
// `<marker>.ready`. With a second argument it exits 0 once that file exists: a worker that has finished its shutdown.
const WORKER = `
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [marker, exitFile = ''] = process.argv.slice(2);
const cmd = join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'cmd.exe');
const child = spawn(cmd, ['/d', '/s', '/c', '"start "" /b "' + process.execPath + '" -e "setInterval(function(){},1000);console.log(process.pid)""'], {
  stdio: ['ignore', 'pipe', 'inherit'],
  windowsVerbatimArguments: true,
  windowsHide: true,
});
child.stdout.once('data', (chunk) => {
  writeFileSync(marker + '.ready', JSON.stringify({ pid: process.pid, grandchild: Number(chunk.toString().trim()) }));
});
setInterval(() => exitFile !== '' && existsSync(exitFile) && process.exit(0), 20);
`;
const WEB = `
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [marker] = process.argv.slice(2);
writeFileSync(marker + '.ready', JSON.stringify({ pid: process.pid }));
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitUntil(check, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25); // NOSONAR S9382: a poll
  }
}

/** `taskkill /F` on those of `pids` that are still the test's own process: a pid a later process took is left alone (R1109). */
async function endWhatIsOurs(known, pids) {
  let ours;
  try {
    ours = new Set(await stillOurs(known));
  } catch (e) {
    // A PowerShell that stalls must not hide the failure that brought the test here: the processes are left, and the line says so.
    console.error(`cleanup: could not tell which of ${pids.join(', ')} are the test's own (${e.message}): they are left running`);
    return;
  }
  for (const pid of pids.filter((p) => ours.has(p))) await run(TASKKILL, ['/F', '/PID', String(pid)], { windowsHide: true }).catch(() => undefined); // NOSONAR S9382: a cleanup, one process at a time
}

describe('the supervisor in the helper job (Windows)', { skip: SKIP }, () => {
  let dir;
  /** A folder with start.mjs, and helper/aim-helper.exe beside it when `withHelper`. */
  const layout = async (name, withHelper) => {
    const folder = join(dir, name);
    await mkdir(folder, { recursive: true });
    await copyFile(START, join(folder, 'start.mjs'));
    if (withHelper) {
      await mkdir(join(folder, 'helper'));
      await copyFile(join(dir, 'aim-helper.exe'), join(folder, 'helper', 'aim-helper.exe'));
    }
    return folder;
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-job-'));
    await writeFile(join(dir, 'worker.mjs'), WORKER);
    await writeFile(join(dir, 'web.mjs'), WEB);
    await run(process.execPath, [BUILD, `--out=${join(dir, 'aim-helper.exe')}`], { windowsHide: true });
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Starts the copy of start.mjs in `folder` over the stand-in worker and web; resolves once both are up. */
  async function launch(folder, name, exitFile) {
    const cmds = [
      [process.execPath, join(dir, 'worker.mjs'), join(dir, `${name}-w`), ...(exitFile ? [exitFile] : [])],
      [process.execPath, join(dir, 'web.mjs'), join(dir, `${name}-web`)],
    ];
    const child = spawn(process.execPath, [join(folder, 'start.mjs')], {
      env: { ...process.env, AIM_AUTH: '', AIM_HELPER_PATH: '', AIM_START_CMDS: JSON.stringify(cmds) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    await waitUntil(() => existsSync(join(dir, `${name}-w.ready`)) && existsSync(join(dir, `${name}-web.ready`)), 'the worker and the web');
    const w = JSON.parse(await readFile(join(dir, `${name}-w.ready`), 'utf8'));
    const web = JSON.parse(await readFile(join(dir, `${name}-web.ready`), 'utf8'));
    // Each pid with the moment its process wrote its ready file (the grandchild's pid is in the worker's): a pid is gone unless the process
    // holding it was created by then, as Windows gives a dead pid to the next process (R1109).
    const known = new Map([
      ...knownAliveWhenWritten([w.pid], join(dir, `${name}-w.ready`)),
      ...knownAliveWhenWritten([w.grandchild], join(dir, `${name}-w.ready`)),
      ...knownAliveWhenWritten([web.pid], join(dir, `${name}-web.ready`)),
    ]);
    return { child, exited, stderr: () => stderr, worker: w.pid, grandchild: w.grandchild, web: web.pid, known };
  }

  it('a supervisor killed with taskkill /F (no /T) leaves neither child nor the tool a child started, within 10 s', { timeout: 60_000 }, async () => {
    const folder = await layout('hard', true);
    const sup = await launch(folder, 'hard');
    assert.equal(isRunning(sup.grandchild), true, 'the tool is running');
    // Alive by the creation-time reading too, so "none left" below is not an empty answer to a reading that cannot see them.
    assert.deepEqual((await stillOurs(sup.known)).toSorted((a, b) => a - b), [sup.worker, sup.web, sup.grandchild].toSorted((a, b) => a - b));

    await run(TASKKILL, ['/F', '/PID', String(sup.child.pid)], { windowsHide: true });
    await sup.exited;
    await waitUntil(async () => (await stillOurs(sup.known)).length === 0, 'the job to end the children', 10_000);
    assert.deepEqual(await stillOurs(sup.known), []);
  });

  it('control: without the helper the same kill leaves the tool running (the job is what ends it)', { timeout: 60_000 }, async () => {
    const folder = await layout('control', false);
    const sup = await launch(folder, 'control');
    assert.ok(sup.stderr().includes('the Windows helper is missing'), sup.stderr());

    await run(TASKKILL, ['/F', '/PID', String(sup.child.pid)], { windowsHide: true });
    await sup.exited;
    await sleep(500);
    try {
      assert.deepEqual(await stillOurs(new Map([[sup.grandchild, sup.known.get(sup.grandchild)]])), [sup.grandchild]);
    } finally {
      await endWhatIsOurs(sup.known, [sup.grandchild, sup.web]);
    }
  });

  it('an orderly stop ends with exit 0 and nothing running: job.release lets the supervisor outlive the helper', { timeout: 60_000 }, async () => {
    const folder = await layout('orderly', true);
    const exitFile = join(dir, 'orderly.exit');
    const sup = await launch(folder, 'orderly', exitFile);

    // The worker finishes its shutdown (exit 0): the supervisor ends the web, releases the job, and exits.
    await writeFile(exitFile, '1');
    const result = await sup.exited;
    assert.deepEqual(result, { code: 0, signal: null }, sup.stderr());
    // A supervisor the job had killed would exit 0 as well (the system ends it with that code), so it has to have said it got that far.
    assert.ok(sup.stderr().includes('start: stopped, exit 0'), sup.stderr());
    assert.deepEqual(await stillOurs(new Map([[sup.web, sup.known.get(sup.web)], [sup.worker, sup.known.get(sup.worker)]])), []);
    // The tool the worker left behind goes with the job's last member leaving, or stays: it is the worker's own shutdown that ends tools.
    await endWhatIsOurs(sup.known, [sup.grandchild]);
  });
});
