// The version of a built folder (scripts/start.mjs): the supervisor reads the VERSION file beside itself once, at its start, and hands it to the worker and the web as
// APP_VERSION, whatever the environment held, so that an installed AIM names its own version in its start line, its job manifests and its ASC MHL files. Without the file
// (the container image, a checkout in development) nothing changes. Unit cases first, then the real supervisor with stand-in children, both in a copy of start.mjs in a folder
// of its own, as a built app has it. Run with `corepack pnpm test:scripts`; nothing here waits on a wall-clock margin: each step waits on a file or an exit.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { childEnv, folderVersionOf } from './start.mjs';

const DIR = join('app', 'folder');
/** A `read` that serves `text` for the file `VERSION` of `DIR`, counting its calls in `calls`. */
const serving = (text, calls = []) => (file) => {
  calls.push(file);
  if (file !== join(DIR, 'VERSION')) throw new Error(`asked for ${file}`);
  return text;
};
/** A `read` that fails with this system error. */
const failing = (code) => () => {
  throw Object.assign(new Error(`${code}: the system said so`), { code });
};

describe('folderVersionOf: what the VERSION file beside the supervisor says', () => {
  it('is the version when the first line is MAJOR.MINOR.PATCH, with or without a line end after it', () => {
    for (const text of ['1.19.9\n', '1.19.9', '1.19.9\r\n', '10.0.123\n']) {
      assert.deepEqual(folderVersionOf({ dir: DIR, read: serving(text) }), { version: text.trim() }, JSON.stringify(text));
    }
  });

  it('takes a byte-order mark in front of the version on the first line as part of the line\'s white space (an editor on Windows may write one), and not one on a line of its own', () => {
    assert.deepEqual(folderVersionOf({ dir: DIR, read: serving('﻿1.19.9\n') }), { version: '1.19.9' });
    assert.deepEqual(folderVersionOf({ dir: DIR, read: serving('﻿1.19.9\r\n') }), { version: '1.19.9' });
    assert.equal(folderVersionOf({ dir: DIR, read: serving('﻿\n1.19.9\n') }).version, undefined, 'the first line is the mark alone: not a version');
  });

  it('counts the first line only: later lines may say anything', () => {
    assert.deepEqual(folderVersionOf({ dir: DIR, read: serving('1.19.9\nbuilt on a Tuesday\nnot a version\n') }), { version: '1.19.9' });
  });

  it('reads the file once per call, from the folder given', () => {
    const calls = [];
    folderVersionOf({ dir: DIR, read: serving('1.19.9\n', calls) });
    assert.deepEqual(calls, [join(DIR, 'VERSION')]);
  });

  it('says nothing about a folder with no VERSION file: the environment stands', () => {
    assert.deepEqual(folderVersionOf({ dir: DIR, read: failing('ENOENT') }), {});
  });

  it('is one line about a file that is there and is not a version, and gives no version', () => {
    for (const text of ['', '\n', 'dev\n', '1.19\n', '1.19.9.1\n', 'v1.19.9\n', '1.19.9-rc.1\n', ' \n1.19.9\n', '1.19.9 and more\n']) {
      const found = folderVersionOf({ dir: DIR, read: serving(text) });
      assert.equal(found.version, undefined, JSON.stringify(text));
      assert.match(found.problem, /^start: the VERSION file beside start\.mjs does not hold a version \(MAJOR\.MINOR\.PATCH on its first line\); APP_VERSION stays as the environment has it$/, JSON.stringify(text));
      assert.equal(found.problem.includes('\n'), false, 'one line');
    }
  });

  it('is one line about a file that cannot be read, with the system code, and gives no version', () => {
    for (const code of ['EACCES', 'EISDIR', 'EPERM']) {
      const found = folderVersionOf({ dir: DIR, read: failing(code) });
      assert.equal(found.version, undefined, code);
      assert.equal(found.problem, `start: the VERSION file beside start.mjs could not be read (${code}); APP_VERSION stays as the environment has it`);
    }
  });

  it('names an error with no code as such', () => {
    const found = folderVersionOf({
      dir: DIR,
      read: () => {
        throw new Error('odd');
      },
    });
    assert.equal(found.problem, 'start: the VERSION file beside start.mjs could not be read (no code); APP_VERSION stays as the environment has it');
  });
});

describe('childEnv carries the folder version to the worker and the web', () => {
  it('sets APP_VERSION for both, over a different inherited value', () => {
    for (const role of ['worker', 'web']) {
      assert.equal(childEnv({ role, env: { APP_VERSION: '0.0.1' }, appVersion: '1.19.9' }).APP_VERSION, '1.19.9', role);
      assert.equal(childEnv({ role, env: {}, appVersion: '1.19.9' }).APP_VERSION, '1.19.9', role);
    }
  });

  it('leaves the environment as it is when the folder has no version: a value passes, and none stays none', () => {
    for (const role of ['worker', 'web']) {
      assert.equal(childEnv({ role, env: { APP_VERSION: '2.0.0' } }).APP_VERSION, '2.0.0', role);
      assert.equal('APP_VERSION' in childEnv({ role, env: {} }), false, role);
    }
  });

  it('never gives the door a version: its environment is an allow-list', () => {
    assert.equal('APP_VERSION' in childEnv({ role: 'door', env: { APP_VERSION: '2.0.0' }, appVersion: '1.19.9', doorPort: 9000 }), false);
  });

  it('does not leave an inherited spelling of the name in another case beside the folder\'s', () => {
    const out = childEnv({ role: 'worker', env: { app_version: '0.0.1', Path: 'p' }, appVersion: '1.19.9' });
    assert.deepEqual(Object.keys(out).filter((name) => name.toUpperCase() === 'APP_VERSION'), ['APP_VERSION']);
    assert.equal(out.APP_VERSION, '1.19.9');
    assert.equal(out.Path, 'p');
  });

  it('does not change the environment it was given', () => {
    const env = { APP_VERSION: '0.0.1' };
    childEnv({ role: 'worker', env, appVersion: '1.19.9' });
    assert.deepEqual(env, { APP_VERSION: '0.0.1' });
  });
});

// Writes what each child was given to `<marker>.env` (JSON of its APP_VERSION, `null` for none) and appends it to `<marker>.log`, one line per start.
const WORKER = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const [marker, waitFor, starts = '1', code = '0'] = process.argv.slice(2);
const mine = JSON.stringify(process.env.APP_VERSION ?? null);
writeFileSync(marker + '.env', mine);
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\\n').length : 0);
// The worker ends the run once the web has been started as often as the test wants, with the code it was given: the supervisor then stops the rest and ends with that code.
const timer = setInterval(() => {
  if (lines(waitFor + '.log') >= Number(starts)) {
    clearInterval(timer);
    process.exit(Number(code));
  }
}, 20);
`;
const WEB = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const [marker, rewrite = ''] = process.argv.slice(2);
// Ready for its stop before it tells anyone it has started: the worker stand-in ends the run as soon as the line below is in the log.
process.on('SIGTERM', () => process.exit(0));
appendFileSync(marker + '.log', JSON.stringify(process.env.APP_VERSION ?? null) + '\\n');
const starts = readFileSync(marker + '.log', 'utf8').trim().split('\\n').length;
// With a rewrite: the first start changes the folder's VERSION file and dies, so that the restart shows whether the file was read again.
if (rewrite !== '' && starts === 1) {
  writeFileSync(rewrite, '9.9.9\\n');
  process.exit(1);
}
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;

/** The code the worker stand-in ends with: the supervisor ends with the worker's code on both platforms (a worker that ends on its own with 0 is answered differently on each). */
const WORKER_CODE = 37;

let dir;
let folder;
const supervisors = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-version-'));
  folder = join(dir, 'app');
  await mkdir(folder);
  copyFileSync(join(import.meta.dirname, 'start.mjs'), join(folder, 'start.mjs'));
  await writeFile(join(dir, 'worker.mjs'), WORKER);
  await writeFile(join(dir, 'web.mjs'), WEB);
});

// A test that fails before its supervisor has exited must not leave it and its children running: every supervisor still up is killed and the folder goes.
afterEach(async () => {
  const started = supervisors.splice(0);
  for (const { child } of started) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stderr.destroy();
  }
  await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** Runs the COPY of start.mjs (so that `import.meta.dirname` is the built folder) with a worker and a web stand-in; resolves with its code, stderr and what the children saw. */
async function runFolder({ inherited, webRewrites = false, webStarts = 1 } = {}) {
  const worker = [process.execPath, join(dir, 'worker.mjs'), join(dir, 'w'), join(dir, 'web'), String(webStarts), String(WORKER_CODE)];
  const web = [process.execPath, join(dir, 'web.mjs'), join(dir, 'web'), ...(webRewrites ? [join(folder, 'VERSION')] : [])];
  const env = { ...process.env, AIM_AUTH: '', AIM_START_KILL_AFTER_MS: '', AIM_START_WEB_BACKOFF_MS: '50', AIM_START_WEB_BACKOFF_MAX_MS: '50', AIM_CONFIG_DIR: join(dir, 'cfg'), AIM_START_CMDS: JSON.stringify([worker, web]) };
  delete env.APP_VERSION;
  if (inherited !== undefined) env.APP_VERSION = inherited;
  const child = spawn(process.execPath, [join(folder, 'start.mjs')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
  supervisors.push({ child, exited });
  const { code, stderr: said } = await exited;
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : undefined);
  return { code, stderr: said, worker: read('w.env'), webLines: (read('web.log') ?? '').trim().split('\n').filter((line) => line !== '') };
}

const versionFile = (text) => writeFileSync(join(folder, 'VERSION'), text);

describe('the real supervisor in a built folder', () => {
  it('gives the worker and the web the folder version, over a different value of its own environment', { timeout: 30_000 }, async () => {
    versionFile('1.19.9\n');
    const ran = await runFolder({ inherited: '0.0.1' });
    assert.equal(ran.code, WORKER_CODE, ran.stderr);
    assert.equal(ran.worker, '"1.19.9"', ran.stderr);
    assert.deepEqual(ran.webLines, ['"1.19.9"'], ran.stderr);
  });

  it('gives it where the environment held none', { timeout: 30_000 }, async () => {
    versionFile('1.19.9\n');
    const ran = await runFolder();
    assert.equal(ran.code, WORKER_CODE, ran.stderr);
    assert.deepEqual([ran.worker, ran.webLines], ['"1.19.9"', ['"1.19.9"']], ran.stderr);
  });

  it('passes the environment on as it is when the folder has no VERSION file, and says nothing about it', { timeout: 30_000 }, async () => {
    const ran = await runFolder({ inherited: '2.0.0' });
    assert.equal(ran.code, WORKER_CODE, ran.stderr);
    assert.deepEqual([ran.worker, ran.webLines], ['"2.0.0"', ['"2.0.0"']], ran.stderr);
    assert.equal(ran.stderr.includes('VERSION'), false, ran.stderr);
  });

  it('leaves none as none when there is no file and no value', { timeout: 30_000 }, async () => {
    const ran = await runFolder();
    assert.equal(ran.code, WORKER_CODE, ran.stderr);
    assert.deepEqual([ran.worker, ran.webLines], ['null', ['null']], ran.stderr);
  });

  for (const text of ['', 'dev\n']) {
    it(`says one line and leaves the environment alone when the file holds ${JSON.stringify(text)}`, { timeout: 30_000 }, async () => {
      versionFile(text);
      const ran = await runFolder({ inherited: '2.0.0' });
      assert.equal(ran.code, WORKER_CODE, ran.stderr);
      assert.deepEqual([ran.worker, ran.webLines], ['"2.0.0"', ['"2.0.0"']], ran.stderr);
      const said = ran.stderr.split('\n').filter((line) => line.includes('VERSION file'));
      assert.equal(said.length, 1, ran.stderr);
      assert.ok(said[0].startsWith('start: the VERSION file beside start.mjs does not hold a version'), said[0]);
    });
  }

  it('says one line and goes on, the environment untouched, when VERSION is a folder and cannot be read', { timeout: 30_000 }, async () => {
    await mkdir(join(folder, 'VERSION'));
    const ran = await runFolder({ inherited: '2.0.0' });
    assert.equal(ran.code, WORKER_CODE, ran.stderr);
    assert.deepEqual([ran.worker, ran.webLines], ['"2.0.0"', ['"2.0.0"']], ran.stderr);
    const said = ran.stderr.split('\n').filter((line) => line.includes('VERSION file'));
    assert.equal(said.length, 1, ran.stderr);
    assert.match(said[0], /^start: the VERSION file beside start\.mjs could not be read \([A-Z]+\); APP_VERSION stays as the environment has it$/);
  });

  it('counts the first line only', { timeout: 30_000 }, async () => {
    versionFile('1.19.9\nsecond line\n');
    const ran = await runFolder({ inherited: '0.0.1' });
    assert.equal(ran.code, WORKER_CODE, ran.stderr);
    assert.equal(ran.worker, '"1.19.9"', ran.stderr);
  });

  it('reads the file once: a web that is restarted after the file changed still gets the version read at the start', { timeout: 30_000 }, async () => {
    versionFile('1.19.9\n');
    const ran = await runFolder({ webRewrites: true, webStarts: 2 });
    assert.equal(ran.code, WORKER_CODE, ran.stderr);
    assert.deepEqual(ran.webLines, ['"1.19.9"', '"1.19.9"'], ran.stderr);
    assert.equal(readFileSync(join(folder, 'VERSION'), 'utf8'), '9.9.9\n', 'the stand-in did change the file');
  });
});
