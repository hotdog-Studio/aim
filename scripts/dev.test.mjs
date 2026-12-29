// Tests for the development runner (scripts/dev.mjs, the root `pnpm dev`). The commands and the defaults
// are checked as plain values; the wiring is checked with real child processes standing in for the worker and the web
// app (AIM_DEV_CMDS), because starting `next dev` here would compile the web app. The case that sends Ctrl-C runs on
// POSIX only: Windows has no catchable SIGINT for a child process.
// Run with `node --test scripts/dev.test.mjs` (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { devCommands, devDefaults, launch, makeDefaultDirs } from './dev.mjs';
import { ANNOUNCE_SOURCE, knownAliveWhenWritten, readyJson, stillOurs } from './test-processes.mjs';

// The waits below have no deadline of their own: the runner's timeout of the case that calls one ends the case. A wait that is still going when its case has timed out ends when the
// file's cases are over (it would otherwise keep this file's process running for ever).
const fileOver = new globalThis.AbortController();
after(() => fileOver.abort());

const DEV = join(import.meta.dirname, 'dev.mjs');
const ROOT = resolve(import.meta.dirname, '..');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX only: Windows has no catchable SIGINT or SIGTERM (a stop is tested through the tree killer)';

// Writes `<marker>.ready` with its environment once its handlers are in place, then waits. On SIGINT or SIGTERM it
// writes `<marker>` with the signal and exits 0. It also exits once its test's directory is gone, so a failing test
// leaves nothing running.
const STANDIN = `
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker] = process.argv.slice(2);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    writeFileSync(marker, signal);
    process.exit(0);
  });
}
const keys = ['AIM_CONFIG_DIR', 'AIM_FAKE_DEVICES', 'AIM_ALLOWED_ROOTS'];
announce(marker + '.ready', JSON.stringify({ pid: process.pid, cwd: process.cwd(), env: Object.fromEntries(keys.map((k) => [k, process.env[k]])) }));
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;

let dir;
const runs = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-dev-'));
  await writeFile(join(dir, 'standin.mjs'), STANDIN);
});

// A failed test leaves its runner and the stand-ins up, and `node --test` would wait for them: kill the runner, then the
// directory goes, which ends the stand-ins.
afterEach(async () => {
  const started = runs.splice(0);
  for (const { child } of started) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stderr.destroy();
  }
  await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const standin = (name) => ({ argv: [process.execPath, join(dir, 'standin.mjs'), join(dir, name)], cwd: dir });

/** Starts dev.mjs with these commands; `exited` resolves with its code and stderr. */
function startDev(commands, env = {}) {
  const child = spawn(process.execPath, [DEV], {
    cwd: ROOT,
    env: {
      ...process.env,
      AIM_CONFIG_DIR: join(dir, 'config'),
      AIM_FAKE_DEVICES: join(dir, 'devices'),
      AIM_ALLOWED_ROOTS: join(dir, 'import'),
      ...env,
      AIM_DEV_CMDS: JSON.stringify(commands),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolveExit, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolveExit({ code, signal, stderr }));
  });
  runs.push({ child, exited });
  return { child, exited, stderr: () => stderr };
}

// The two waits below have no deadline of their own: the runner's timeout of the case that calls them ends a wait that never comes true.
async function waitFor(file) {
  while (!existsSync(file)) await sleep(20, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
}

async function waitUntil(check) {
  while (!(await check())) await sleep(20, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
}

const readyOf = (name) => readyJson(join(dir, `${name}.ready`));

describe('devCommands', () => {
  it('lists the worker first, then the web app, each with its package folder as the working directory', () => {
    const [worker, web] = devCommands(ROOT);
    assert.deepEqual(worker, { argv: [process.execPath, '--watch', 'src/main.ts'], cwd: join(ROOT, 'apps', 'worker') });
    assert.equal(web.argv[0], process.execPath);
    assert.equal(web.argv[2], 'dev');
    assert.equal(web.cwd, join(ROOT, 'apps', 'web'));
  });

  it('points at files that exist: the worker’s entry point and Next’s own program', () => {
    const [worker, web] = devCommands(ROOT);
    assert.ok(existsSync(join(worker.cwd, worker.argv[2])), 'apps/worker/src/main.ts');
    assert.ok(existsSync(web.argv[1]), web.argv[1]);
  });

  it('is what the root package.json dev script runs', async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.dev, 'node scripts/dev.mjs');
  });
});

describe('devDefaults', () => {
  it('chooses folders that makeDefaultDirs then makes, and only those', async () => {
    const root = join(dir, 'checkout');
    const defaults = devDefaults({ AIM_FAKE_DEVICES: join(dir, 'mine') }, root);
    makeDefaultDirs(defaults);
    assert.ok(existsSync(join(root, '.aim', 'dev', 'config')));
    assert.ok(existsSync(join(root, '.aim', 'dev', 'import')));
    assert.equal(existsSync(join(root, '.aim', 'dev', 'devices')), false);
    assert.equal(existsSync(join(dir, 'mine')), false);
  });

  it('puts the config folder, the fake devices and the picker’s roots under .aim/dev', () => {
    assert.deepEqual(devDefaults({}, '/repo'), {
      AIM_CONFIG_DIR: join('/repo', '.aim', 'dev', 'config'),
      AIM_FAKE_DEVICES: join('/repo', '.aim', 'dev', 'devices'),
      AIM_ALLOWED_ROOTS: join('/repo', '.aim', 'dev', 'import'),
    });
  });

  it('keeps every variable that is set, and fills in an empty one', () => {
    const defaults = devDefaults({ AIM_CONFIG_DIR: '/mine', AIM_FAKE_DEVICES: '' }, '/repo');
    assert.deepEqual(Object.keys(defaults).toSorted(), ['AIM_ALLOWED_ROOTS', 'AIM_FAKE_DEVICES']);
  });
});

describe('dev.mjs', () => {
  it('starts the worker and the web app together, in their folders, with the environment a fake-device run needs', { timeout: 15_000 }, async () => {
    startDev([standin('worker'), standin('web')]);
    await waitFor(join(dir, 'worker.ready'));
    await waitFor(join(dir, 'web.ready'));

    for (const name of ['worker', 'web']) {
      const ready = await readyOf(name);
      assert.equal(ready.env.AIM_CONFIG_DIR, join(dir, 'config'));
      assert.equal(ready.env.AIM_FAKE_DEVICES, join(dir, 'devices'));
      assert.equal(ready.env.AIM_ALLOWED_ROOTS, join(dir, 'import'));
    }
    assert.notEqual((await readyOf('worker')).pid, (await readyOf('web')).pid);
  });

  it('leaves a folder you named alone', { timeout: 15_000 }, async () => {
    const root = join(dir, 'named');
    startDev([standin('worker'), standin('web')], { AIM_CONFIG_DIR: root, AIM_FAKE_DEVICES: join(dir, 'f'), AIM_ALLOWED_ROOTS: join(dir, 'r') });
    await waitFor(join(dir, 'worker.ready'));
    assert.equal(existsSync(root), false, 'a folder you name is yours to create');
    assert.equal((await readyOf('worker')).env.AIM_CONFIG_DIR, root);
  });

  it('prints the three folders it uses on its first line, the allowed roots included', { timeout: 15_000 }, async () => {
    const sup = startDev([standin('worker'), standin('web')]);
    await waitFor(join(dir, 'worker.ready'));
    await waitUntil(() => sup.stderr().includes('allowed roots'));
    const first = sup.stderr().split('\n')[0];
    assert.ok(first.includes(`config ${join(dir, 'config')};`), first);
    assert.ok(first.includes(`fake devices ${join(dir, 'devices')} `), first);
    assert.ok(first.includes(`allowed roots ${join(dir, 'import')} `), first);
  });

  it('ends with the worker, stopping the web app', { timeout: 60_000 }, async () => {
    // The worker crashes once the web app is up: a crash that came first would race the stand-in's start, and a stop
    // that reached it before its handlers were in place would end it with no web.ready to read (about 1 run in 4 on Linux).
    // The bounds (the test's 60 s, the stand-in's 30 s, the last wait's 45 s) only end a hang: on a loaded machine (several test runs at once, a build)
    // the start can take long, and a bound proves nothing here.
    const crashOnceWebIsUp = `const fs = require('fs');
      const ready = ${JSON.stringify(join(dir, 'web.ready'))};
      const deadline = Date.now() + 30000;
      setInterval(() => {
        if (fs.existsSync(ready)) process.exit(37);
        if (Date.now() > deadline) process.exit(98);
      }, 20);`;
    const crash = { argv: [process.execPath, '-e', crashOnceWebIsUp], cwd: dir };
    const { exited } = startDev([crash, standin('web')]);
    const result = await exited;
    assert.equal(result.code, 37);
    assert.ok(result.stderr.includes('exited with 37; stopping the rest'), result.stderr);
    // The stand-in web app was stopped with the worker, not left running.
    // Gone unless the process holding the pid was created by the time the stand-in wrote its ready file: Windows gives a dead pid to the
    // next process, so the pid alone cannot show it is gone.
    const { pid } = await readyOf('web');
    const web = knownAliveWhenWritten([pid], join(dir, 'web.ready'));
    await waitUntil(async () => (await stillOurs(web)).length === 0);
  });

  it('stops both on Ctrl-C (SIGINT) and exits 0', { skip: POSIX_ONLY, timeout: 15_000 }, async () => {
    const { child, exited } = startDev([standin('worker'), standin('web')]);
    await waitFor(join(dir, 'worker.ready'));
    await waitFor(join(dir, 'web.ready'));
    const pids = [(await readyOf('worker')).pid, (await readyOf('web')).pid];

    child.kill('SIGINT');
    const result = await exited;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(join(dir, 'worker'), 'utf8'), 'SIGINT');
    assert.equal(await readFile(join(dir, 'web'), 'utf8'), 'SIGINT');
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), 'the stand-in is gone');
  });

  it('stops both on SIGTERM too', { skip: POSIX_ONLY, timeout: 15_000 }, async () => {
    const { child, exited } = startDev([standin('worker'), standin('web')]);
    await waitFor(join(dir, 'worker.ready'));
    await waitFor(join(dir, 'web.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(join(dir, 'worker'), 'utf8'), 'SIGTERM');
    assert.equal(await readFile(join(dir, 'web'), 'utf8'), 'SIGTERM');
  });
});

describe('launch: a stop on win32 is over only when the tree killer is', () => {
  const hold = (extra) => ({ argv: [process.execPath, '-e', `setInterval(() => {}, 1000)${extra ?? ''}`], cwd: dir });

  it('reports the child\'s exit (as 0, a stop is not a failure) only after the tree killer has finished', { timeout: 15_000 }, async () => {
    const release = Promise.withResolvers();
    const seen = [];
    let gone;
    const handle = launch(hold(), process.env, 'win32', (child, signal, platform) => {
      seen.push([signal, platform]);
      gone = once(child, 'exit');
      child.kill();
      return release.promise;
    });
    const exits = [];
    handle.on('exit', (code) => exits.push(code));
    handle.kill('SIGTERM');
    // The child is gone, and its exit event has been delivered to the supervisor's side, before the killer is released.
    await gone;
    await nextTurn();
    assert.deepEqual(exits, []);
    release.resolve();
    await waitUntil(() => exits.length > 0);
    assert.deepEqual(exits, [0]);
    assert.deepEqual(seen, [['SIGTERM', 'win32']]);
  });

  it('a tree killer that failed has still finished: the exit is forwarded, and the failure is said, not left as a rejection nobody hears', { timeout: 15_000 }, async () => {
    const lines = [];
    const writeError = console.error;
    console.error = (line) => lines.push(String(line));
    try {
      const handle = launch(hold(), process.env, 'win32', (child) => {
        child.kill();
        return Promise.reject(new Error('taskkill went wrong'));
      });
      const exits = [];
      handle.on('exit', (code) => exits.push(code));
      handle.kill('SIGTERM');
      await waitUntil(() => exits.length > 0);
      assert.deepEqual(exits, [0]);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /ending the process tree of pid \d+ failed: taskkill went wrong/);
    } finally {
      console.error = writeError;
    }
  });

  it('a listener that throws on the forwarded exit is heard as the handle\'s error', { timeout: 15_000 }, async () => {
    const handle = launch(hold(), process.env, 'win32', (child) => {
      child.kill();
    });
    const errors = [];
    handle.on('error', (err) => errors.push(err.message));
    handle.on('exit', () => {
      throw new Error('listener failed');
    });
    handle.kill('SIGTERM');
    await waitUntil(() => errors.length > 0);
    assert.deepEqual(errors, ['listener failed']);
  });

  it('elsewhere a stop reports the exit code the child chose, without waiting for anything', { timeout: 15_000 }, async () => {
    const handle = launch(hold(), process.env, 'linux', (child, signal) => {
      child.kill(signal);
    });
    const exits = [];
    handle.on('exit', (code, signal) => exits.push([code, signal]));
    handle.kill('SIGTERM');
    await waitUntil(() => exits.length > 0);
    assert.deepEqual(exits, [[null, 'SIGTERM']]);
  });
});
