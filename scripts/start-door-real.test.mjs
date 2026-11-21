// The REAL supervisor (scripts/start.mjs) over a fake tree of real processes with a fake door (Task 228a, design 6.7), on both machines: the lines `lan on` and `lan off` on its
// standard input under the parent link, the status lines on its standard output (and nothing else there), the door's environment and stdio, the refusals, the door ended first
// in a stop (the worker sees no door when it is stopped), a door that dies and comes back, and the line bound. The real door (scripts/lan-door.mjs) is never started here: it
// would listen on this machine's real network addresses. AIM_START_DOOR_CMD, like AIM_START_CMDS, exists for these tests. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ANNOUNCE_SOURCE, readReady, readyObject, readyPort } from './test-processes.mjs';

const START = join(import.meta.dirname, 'start.mjs');

// The worker stand-in: the lock, the token and the stop route of the real one. When it is stopped (the route, or SIGTERM) it first tries the door's port (`<dir>/d.port`, written by
// the door stand-in) and records whether anything answered: a stop that ended the door first finds nothing there.
const FAKE_WORKER = `
import http from 'node:http';
import net from 'node:net';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
${ANNOUNCE_SOURCE}
const [cfg, marker] = process.argv.slice(2);
const token = 'fake-token';
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
const doorAnswers = () => new Promise((resolve) => {
  const file = join(dirname(marker), 'd.port');
  if (!existsSync(file)) return resolve(false);
  const socket = net.connect(Number(readFileSync(file, 'utf8')), '127.0.0.1');
  socket.on('connect', () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});
let stopped = false;
const stop = async () => {
  if (stopped) return;
  stopped = true;
  announce(marker + '.doorUpAtStop', String(await doorAnswers()));
  // A test holds the worker in its stop (like a worker finishing an import) until it removes this file.
  while (existsSync(marker + '.hold')) await new Promise((resolve) => setTimeout(resolve, 20));
  writeFileSync(marker + '.stopping', '1');
  rmSync(join(cfg, 'aim.lock'), { force: true });
  process.exit(0);
};
process.on('SIGTERM', stop);
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/shutdown' && req.headers.authorization === 'Bearer ' + token) {
    res.statusCode = 202;
    res.end('{"stopping":true}', () => setImmediate(stop));
  } else {
    res.statusCode = 401;
    res.end();
  }
});
console.log('the stand-in worker says hello on its standard output');
writeFileSync(join(cfg, 'aim.lock'), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
writeFileSync(join(cfg, 'worker.token'), token);
server.listen(Number(new URL(process.env.AIM_WORKER_URL).port), '127.0.0.1', () => writeFileSync(marker + '.ready', String(process.pid)));
setInterval(() => {
  if (!existsSync(cfg)) process.exit(0);
  // A test makes the worker end by itself (a crash) by making this file.
  if (existsSync(marker + '.die')) process.exit(1);
}, 50);
`;

// The web stand-in: counts its starts, records its environment, exits 143 on SIGTERM, exits 1 once \`<marker>.die\` exists, and ends when its folder is gone.
const FAKE_WEB = `
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker] = process.argv.slice(2);
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
appendFileSync(marker + '.log', process.pid + '\\n');
announce(marker + '.env', JSON.stringify({ secret: process.env.AIM_DESKTOP_SECRET ?? null, hostname: process.env.HOSTNAME ?? null, port: process.env.PORT ?? null }));
process.on('SIGTERM', () => process.exit(143));
console.log('the stand-in web writes to its standard output too');
writeFileSync(marker + '.ready', String(process.pid));
setInterval(() => {
  if (!existsSync(dirname(marker))) process.exit(0);
  if (existsSync(marker + '.die')) { rmSync(marker + '.die'); process.exit(1); }
}, 20);
`;

// The door stand-in: records its environment and argv, listens on a port of its own (\`<dir>/d.port\`), prints one report line on its standard output, logs on its standard error,
// ends on SIGTERM (and says so), ends when its standard input ends (the parent watch), exits 1 once \`<marker>.die\` exists, and ends when its folder is gone.
const FAKE_DOOR = `
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker] = process.argv.slice(2);
process.stderr.on('error', () => {});
process.stdout.on('error', () => {});
appendFileSync(marker + '.log', process.pid + '\\n');
announce(marker + '.env', JSON.stringify({
  AIM_DOOR_PORT: process.env.AIM_DOOR_PORT ?? null,
  AIM_DESKTOP_SECRET: process.env.AIM_DESKTOP_SECRET ?? null,
  AIM_PARENT_WATCH: process.env.AIM_PARENT_WATCH ?? null,
  names: Object.keys(process.env),
  argv: process.argv.slice(2),
}));
process.on('SIGTERM', () => { writeFileSync(marker + '.ended', String(process.hrtime.bigint())); process.exit(0); });
if (process.env.AIM_PARENT_WATCH === '1') { process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); }
console.error('the door stand-in writes to its standard error');
const server = createServer((socket) => { socket.on('error', () => {}); socket.end(); });
server.on('error', () => {});
server.listen(0, '127.0.0.1', () => {
  announce(join(dirname(marker), 'd.port'), String(server.address().port));
  process.stdout.write(JSON.stringify({ held: [{ address: '10.0.0.5', family: 4, interface: 'eth0' }], failed: [], port: Number(process.env.AIM_DOOR_PORT) }) + '\\n');
});
setInterval(() => {
  if (!existsSync(dirname(marker))) process.exit(0);
  if (existsSync(marker + '.die')) { rmSync(marker + '.die'); process.exit(1); }
}, 20);
`;

describe('the real supervisor and its door, over a fake tree (both machines)', () => {
  let dir;
  let cfg;
  let port;
  let webPort;
  const supervisors = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-door-'));
    cfg = join(dir, 'cfg');
    await mkdir(cfg);
    await writeFile(join(dir, 'worker.mjs'), FAKE_WORKER);
    await writeFile(join(dir, 'web.mjs'), FAKE_WEB);
    await writeFile(join(dir, 'door.mjs'), FAKE_DOOR);
    port = await freePort();
    webPort = await freePort();
  });

  afterEach(async () => {
    const started = supervisors.splice(0);
    for (const { child } of started) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child.stderr.destroy();
      child.stdout.destroy();
    }
    await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const baseEnv = () => ({
    ...process.env,
    AIM_AUTH: undefined,
    AIM_USERNAME: undefined,
    HOSTNAME: undefined,
    AIM_PARENT_LINK: 'stdin',
    AIM_LOG_FILE: undefined,
    AIM_START_KILL_AFTER_MS: '',
    AIM_CONFIG_DIR: cfg,
    AIM_WORKER_URL: `http://127.0.0.1:${port}`,
    AIM_DESKTOP_SECRET: 'the-window-secret',
    PORT: String(webPort),
  });
  const tree = () => [
    [process.execPath, join(dir, 'worker.mjs'), cfg, join(dir, 'w')],
    [process.execPath, join(dir, 'web.mjs'), join(dir, 'web')],
  ];

  /** Runs start.mjs over the fake tree and the fake door; `stdout()` is what it wrote to its standard output, `stderr()` its log. */
  function startSupervisor(env = {}) {
    const child = spawn(process.execPath, [START], {
      env: { ...baseEnv(), AIM_START_DOOR_CMD: JSON.stringify([process.execPath, join(dir, 'door.mjs'), join(dir, 'd')]), ...env, AIM_START_CMDS: JSON.stringify(tree()) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stdin.on('error', () => undefined);
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({ code, signal, stderr, stdout }));
    });
    supervisors.push({ child, exited });
    return {
      child,
      exited,
      stderr: () => stderr,
      stdout: () => stdout,
      statuses: () => stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line.slice('@aim '.length))),
    };
  }

  async function until(check, what, ms = 10_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(20); // NOSONAR S9382: a poll with a bound, the proof is the condition
    }
  }
  const ready = async (sup) => {
    await until(() => existsSync(join(dir, 'w.ready')) && existsSync(join(dir, 'web.ready')), 'the worker and the web');
    return sup;
  };
  const doorStarts = () => (existsSync(join(dir, 'd.log')) ? readFileSync(join(dir, 'd.log'), 'utf8').trim().split('\n').length : 0);
  /** What the worker stand-in found at its stop (`true` or `false`), once it has written it: waited for by its content, not by the file's existence. */
  const doorUpAtStop = () => readReady(join(dir, 'w.doorUpAtStop'), (text) => (text === 'true' || text === 'false' ? text : undefined));
  const doorAnswers = async () => {
    if (!existsSync(join(dir, 'd.port'))) return false;
    const at = await readyPort(join(dir, 'd.port'));
    return new Promise((resolve) => {
      const socket = connect(at, '127.0.0.1');
      socket.on('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.on('error', () => resolve(false));
    });
  };
  const statusOf = (sup, state) => sup.statuses().filter((s) => s.state === state);

  it('`lan on` starts the door; its report comes back as an @aim line with the web\'s port; the standard output holds nothing else, though both children write to theirs', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    assert.deepEqual(sup.statuses(), [{ type: 'door', state: 'on', port: webPort, held: [{ address: '10.0.0.5', family: 4, interface: 'eth0' }], failed: [] }]);
    for (const line of sup.stdout().split('\n').filter((l) => l !== '')) assert.ok(line.startsWith('@aim {'), `a stray line on the standard output: ${line}`);
    assert.ok(sup.stdout().endsWith('\n'));
    assert.doesNotMatch(sup.stdout(), /stand-in/, 'no child wrote to the status channel');
    assert.match(sup.stderr(), /the stand-in worker says hello on its standard output/, 'the children\'s output goes to the standard error');
    assert.match(sup.stderr(), /the door stand-in writes to its standard error/);
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  it('the door gets the web\'s port in its environment and nothing in its arguments, and not the window\'s secret; the web keeps it', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\n');
    const env = await readyObject(join(dir, 'd.env'));
    assert.equal(env.AIM_DOOR_PORT, String(webPort));
    assert.equal(env.AIM_DESKTOP_SECRET, null);
    assert.deepEqual(env.argv, [join(dir, 'd')], 'only what the test seam gave (the real command has the script and nothing else)');
    assert.equal(env.AIM_PARENT_WATCH, '1', 'on Windows too: the door ends itself when its standard input ends');
    assert.equal((await readyObject(join(dir, 'web.env'))).secret, 'the-window-secret');
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  it('the door gets an allow-list: none of the passwords, paths or switches of the supervisor\'s own environment reach it', { timeout: 30_000 }, async () => {
    const sup = await ready(
      startSupervisor({ AIM_PASSWORD: 'a-password', RCLONE_CONFIG_PASS: 'rclone-pass', AIM_USERNAME: 'admin', AIM_WORKER_TOKEN: 'tok', SOME_API_KEY: 'key' }),
    );
    sup.child.stdin.write('lan on\n');
    const { names } = await readyObject(join(dir, 'd.env'));
    const lower = names.map((n) => n.toLowerCase());
    for (const secret of ['aim_password', 'rclone_config_pass', 'aim_username', 'aim_worker_token', 'some_api_key', 'aim_desktop_secret', 'aim_start_cmds', 'aim_start_door_cmd', 'aim_config_dir', 'aim_parent_link', 'aim_worker_url', 'port', 'hostname', 'aim_log_file']) {
      assert.equal(lower.includes(secret), false, `${secret} reached the door`);
    }
    assert.ok(lower.includes('aim_door_port') && lower.includes('aim_parent_watch'));
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  it('a second `lan on` changes nothing: one door, one status line', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\nlan on\n  lan on  \n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    sup.child.stdin.write('lan on\n');
    // The next line of the parent is read after the one before it: this one is answered, so the `lan on`s are all through.
    sup.child.stdin.write('lan off\n');
    await until(() => statusOf(sup, 'off').length === 1, 'the off line');
    assert.equal(doorStarts(), 1);
    assert.equal(statusOf(sup, 'on').length, 1);
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  for (const [name, env, reason] of [
    ['AIM_AUTH=off', { AIM_AUTH: 'off' }, 'login-off'],
    ['an empty AIM_USERNAME', { AIM_USERNAME: '' }, 'login-off'],
    ['HOSTNAME=0.0.0.0', { HOSTNAME: '0.0.0.0' }, 'not-loopback'],
    ['an empty HOSTNAME', { HOSTNAME: '' }, 'not-loopback'],
  ]) {
    it(`refuses \`lan on\` with ${name}: the line says why, and no door starts`, { timeout: 30_000 }, async () => {
      const sup = await ready(startSupervisor(env));
      sup.child.stdin.write('lan on\n');
      await until(() => statusOf(sup, 'refused').length === 1, 'the refused line');
      assert.deepEqual(sup.statuses(), [{ type: 'door', state: 'refused', reason }]);
      sup.child.stdin.write('lan off\n');
      await until(() => statusOf(sup, 'off').length === 1, 'the off line');
      assert.equal(doorStarts(), 0, 'it never started');
      sup.child.stdin.write('stop\n');
      assert.equal((await sup.exited).code, 0);
    });
  }

  it('`lan off` ends the door and says off; `lan on` after it starts a new one', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the first on line');
    assert.equal(await doorAnswers(), true);
    sup.child.stdin.write('lan off\n');
    await until(() => statusOf(sup, 'off').length === 1, 'the off line');
    await until(async () => !(await doorAnswers()), 'the door to be gone');
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 2, 'the second on line');
    assert.equal(doorStarts(), 2);
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  it('a stop ends the door FIRST: when the worker is stopped nothing answers on the door\'s port, and the log says the order', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    assert.equal(await doorAnswers(), true);
    sup.child.stdin.write('stop\n');
    const result = await sup.exited;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readFileSync(join(dir, 'w.doorUpAtStop'), 'utf8'), 'false', 'the door was gone when the worker was stopped');
    const at = (text) => result.stderr.indexOf(text);
    assert.ok(at('start: stop: ending the door first') > -1 && at('start: stop: ending the door first') < at('start: stop: the worker exited'), result.stderr);
    assert.match(result.stderr, /start: stop: the door (exited with|was killed by)/);
    assert.ok(statusOf({ statuses: () => result.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l.slice(5))) }, 'off').length >= 1, 'and it said off');
    assert.equal(await doorAnswers(), false);
  });

  it('a door that dies is said to be down and is started again, and says on again', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor({ AIM_START_WEB_BACKOFF_MS: '50', AIM_START_WEB_BACKOFF_MAX_MS: '50' }));
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    await writeFile(join(dir, 'd.die'), '1');
    await until(() => statusOf(sup, 'down').length === 1, 'the down line');
    await until(() => statusOf(sup, 'on').length === 2, 'the second on line');
    assert.equal(doorStarts(), 2);
    assert.deepEqual(
      sup.statuses().map((s) => s.state),
      ['on', 'down', 'on'],
    );
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  it('a line of the parent over 256 bytes is dropped whole, and so is a "lan on" padded past it; an unknown line is said once; stop still works', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write(`lan on${' '.repeat(300)}\n`);
    sup.child.stdin.write('x'.repeat(5000));
    sup.child.stdin.write(`\nwhat is this\nwhat is this\nlan sideways\n`);
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    assert.equal(doorStarts(), 1, 'the padded line did not start a door, the plain one did');
    assert.equal(sup.stderr().split('what is this').length - 1, 1, 'said once per distinct text');
    assert.match(sup.stderr(), /ignored a line of the parent that is not a command: "lan sideways"/);
    assert.equal((sup.stderr().match(/dropped a line of the parent longer than 256 bytes/g) ?? []).length, 2);
    sup.child.stdin.write(`stop${' '.repeat(300)}\n`);
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  it('the web that ends ends AIM with its own code, door first, worker stopped in order, and the web is not started again', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    await writeFile(join(dir, 'web.die'), '1');
    const result = await sup.exited;
    assert.equal(result.code, 70, result.stderr);
    assert.ok(existsSync(join(dir, 'w.stopping')), 'the worker was stopped in order');
    assert.equal(readFileSync(join(dir, 'w.doorUpAtStop'), 'utf8'), 'false');
    assert.equal(readFileSync(join(dir, 'web.log'), 'utf8').trim().split('\n').length, 1);
    assert.match(result.stderr, /under the parent link a web that ends ends AIM/);
  });

  it('WITHOUT the parent link `lan on` is only text: nothing reads it, no door starts, and no status line is written', { timeout: 30_000 }, async () => {
    const sup = startSupervisor({ AIM_PARENT_LINK: undefined });
    sup.child.stdin.write('lan on\nlan off\nstop\n');
    await ready(sup);
    assert.equal(sup.child.exitCode, null, 'the supervisor keeps running');
    assert.equal(doorStarts(), 0);
    assert.doesNotMatch(sup.stdout(), /@aim/, 'no status line without the link (what the children write is theirs, as it always was)');
    sup.child.kill('SIGKILL');
    await sup.exited;
  });

  it('the first act of a web that ends is the line that says so, while the worker is still in its stop; exit 70 comes after, and the door is gone by then', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    await writeFile(join(dir, 'w.hold'), '1');
    await writeFile(join(dir, 'web.die'), '1');
    await until(() => sup.stdout().includes('@aim {"type":"web","state":"ended"}\n'), 'the web-ended line');
    assert.equal(sup.child.exitCode, null, 'the supervisor is still winding down: the worker is held in its stop');
    assert.ok(sup.statuses().findIndex((s) => s.type === 'web') > sup.statuses().findIndex((s) => s.state === 'on'));
    assert.equal(await doorUpAtStop(), 'false', 'the door was gone before the worker was stopped');
    assert.equal(sup.child.exitCode, null);
    await rm(join(dir, 'w.hold'));
    const result = await sup.exited;
    assert.equal(result.code, 70, result.stderr);
  });

  it('`lan on` after the supervisor\'s standard output is destroyed still starts the door, and the supervisor goes on and stops in order', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdout.destroy();
    await sleep(100); // NOSONAR S9382: the reader is gone on our side before the line is sent
    sup.child.stdin.write('lan on\n');
    await until(() => existsSync(join(dir, 'd.port')), 'the door to start');
    assert.equal(doorStarts(), 1);
    assert.equal(await doorAnswers(), true);
    assert.equal(sup.child.exitCode, null, 'the write to the closed pipe did not end the supervisor');
    sup.child.stdin.write('lan off\n');
    await until(async () => !(await doorAnswers()), 'the door to end');
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  for (const value of ['{bad', '"just-a-string"', '[]', '[1]']) {
    it(`a door command that is not an array of strings (${value}) is refused as unavailable under the link: the supervisor runs on, nothing loops, stop works`, { timeout: 30_000 }, async () => {
      const sup = await ready(startSupervisor({ AIM_START_DOOR_CMD: value }));
      sup.child.stdin.write('lan on\nlan on\n');
      await until(() => statusOf(sup, 'refused').length === 2, 'the refused lines');
      assert.deepEqual(statusOf(sup, 'refused'), [{ type: 'door', state: 'refused', reason: 'unavailable' }, { type: 'door', state: 'refused', reason: 'unavailable' }]);
      assert.equal(doorStarts(), 0);
      assert.equal(sup.child.exitCode, null);
      sup.child.stdin.write('stop\n');
      assert.equal((await sup.exited).code, 0);
    });
  }

  it('WITHOUT the link a malformed AIM_START_DOOR_CMD changes nothing: it is not even read, and AIM starts', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor({ AIM_PARENT_LINK: undefined, AIM_START_DOOR_CMD: '{bad' }));
    assert.equal(sup.child.exitCode, null);
    assert.doesNotMatch(sup.stderr(), /SyntaxError|JSON/);
    sup.child.kill('SIGKILL');
    await sup.exited;
  });

  it('a stop the parent did not ask for (a SIGTERM; on Windows the worker ending by itself) writes {"type":"stopping"} first, once, while the worker is still in its stop', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    await writeFile(join(dir, 'w.hold'), '1');
    // Windows has no signal to send to a child (it would end the supervisor outright): there the worker ends by itself, the other stop the parent did not ask for.
    const trigger = process.platform === 'win32' ? () => writeFile(join(dir, 'w.die'), '1') : () => sup.child.kill('SIGTERM');
    await trigger();
    await until(() => sup.stdout().includes('@aim {"type":"stopping"}\n'), 'the stopping line');
    assert.deepEqual(sup.statuses(), [{ type: 'stopping' }], 'one line, and not the web-ended one');
    await rm(join(dir, 'w.hold'));
    const result = await sup.exited;
    assert.deepEqual(result.stdout.split('\n').filter((l) => l !== ''), ['@aim {"type":"stopping"}'], 'nothing else, and said once');
    assert.notEqual(result.code, 70, 'it is not the web-ended code');
  });

  it('the worker ending by itself writes {"type":"stopping"} first on every platform, once, and the supervisor ends with the worker\'s code', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    await writeFile(join(dir, 'w.hold'), '1');
    await writeFile(join(dir, 'w.die'), '1');
    await until(() => sup.stdout().includes('@aim {"type":"stopping"}\n'), 'the stopping line');
    const result = await sup.exited;
    assert.deepEqual(result.stdout.split('\n').filter((l) => l !== ''), ['@aim {"type":"stopping"}']);
    assert.equal(result.code, 1);
  });

  it('a stop the parent asks for, by the line or by closing the pipe, writes no stopping line', { timeout: 30_000 }, async () => {
    const byLine = await ready(startSupervisor());
    byLine.child.stdin.write('stop\n');
    const first = await byLine.exited;
    assert.equal(first.code, 0);
    assert.equal(first.stdout.includes('"stopping"'), false);
    await rm(join(dir, 'w.ready'));
    await rm(join(dir, 'web.ready'));
    const byPipe = await ready(startSupervisor());
    byPipe.child.stdin.end();
    const second = await byPipe.exited;
    assert.equal(second.code, 0);
    assert.equal(second.stdout.includes('"stopping"'), false);
  });

  it('closing the input ends everything with the door: the supervisor and the door both go', { timeout: 30_000 }, async () => {
    const sup = await ready(startSupervisor());
    sup.child.stdin.write('lan on\n');
    await until(() => statusOf(sup, 'on').length === 1, 'the on line');
    sup.child.stdin.end();
    assert.equal((await sup.exited).code, 0);
    assert.equal(await doorAnswers(), false);
  });
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
