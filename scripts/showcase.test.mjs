import assert from 'node:assert/strict';
import console from 'node:console';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { describe, it, mock } from 'node:test';
import { COMPOSE_FILES, LOGIN_OFF_SPEC, PORTS, PROJECT, ROOT, assertE2eFree, completeRuns, composeArgs, describeRuns, cypressArgs, cypressEnv, main, parseArgs, previousRun, pruneRuns, runName, runsIn, showcaseAt, specNames, stackEnv, stages } from './showcase.mjs';

describe('showcase.mjs arguments and names', () => {
  it('parses the options and refuses an unknown one', () => {
    assert.deepEqual(parseArgs([]), { specs: [], keep: false, build: true, reuse: false, visualPass: true, help: false });
    assert.deepEqual(parseArgs(['--spec', 'jobs,cards', '--spec', 'auth', '--keep', '--no-build']), { specs: ['jobs', 'cards', 'auth'], keep: true, build: false, reuse: false, visualPass: true, help: false });
    assert.equal(parseArgs(['--reuse']).keep, true, 'a reused stack is left up');
    assert.throws(() => parseArgs(['--nope']), /Unknown option --nope/);
    assert.throws(() => parseArgs(['--spec']), /--spec needs/);
  });

  it('names a run by its UTC time, so runs sort by name', () => {
    assert.equal(runName(new Date('2026-11-11T12:30:05.123Z')), '2026-11-11T12-30-05Z');
    assert.ok(runName(new Date('2026-11-11T12:30:05Z')) < runName(new Date('2026-11-12T00:00:00Z')));
  });

  it('sorts run names by localeCompare in the order of their code units (the run folders are timestamps, so the two agree)', () => {
    const names = Array.from({ length: 2000 }, (_, i) => runName(new Date(Date.UTC(2026, 0, 1) + ((i * 7_919_113) % 40_000_000_000))));
    assert.deepEqual(names.toSorted((a, b) => a.localeCompare(b, 'en')), names.toSorted());
  });

  it('counts the seeded history back from today 12:00 UTC, so it always stays inside the worker\'s 90 days', () => {
    assert.equal(showcaseAt(new Date('2026-11-11T18:45:10Z')), '2026-11-11T12:00:00.000Z');
    assert.equal(showcaseAt(new Date('2026-11-11T01:00:00Z')), '2026-11-11T12:00:00.000Z');
  });

  it('runs the demo stack with the hooks overlay in a project and on ports of its own', () => {
    assert.deepEqual(COMPOSE_FILES, ['docker-compose.demo.yml', 'docker-compose.demo.hooks.yml']);
    assert.deepEqual(composeArgs('up', '-d'), ['compose', '-f', 'docker-compose.demo.yml', '-f', 'docker-compose.demo.hooks.yml', '-p', PROJECT, 'up', '-d']);
    assert.ok(!Object.values(PORTS).some((p) => [8000, 8090, 8091, 8092].includes(p)), 'neither the e2e stack\'s nor the demo\'s ports');
    assert.deepEqual(stackEnv('img', '/repo'), { AIM_DEMO_IMAGE: 'img', AIM_DEMO_PORT: '8095', AIM_DEMO_SINK_PORT: '8096', AIM_DEMO_NTFY_PORT: '8097', AIM_DEMO_ROOT: '/repo' });
  });

  it('gives Cypress the showcase mode, the run folder, the instant and the stack', () => {
    const env = cypressEnv({ runDir: '/r/run', at: '2026-11-11T12:00:00.000Z' });
    assert.equal(env.AIM_E2E_SHOWCASE, '1');
    assert.equal(env.AIM_SHOWCASE_DIR, '/r/run');
    assert.equal(env.AIM_SHOWCASE_AT, '2026-11-11T12:00:00.000Z');
    assert.equal(env.AIM_E2E_ALIAS, PROJECT);
    assert.equal(env.CYPRESS_BASE_URL, 'http://127.0.0.1:8095');
  });

  it('runs Chrome with a junit report in the run folder, and only the specs asked for', () => {
    const all = cypressArgs({ runDir: '/r/run', specs: [] });
    assert.deepEqual(all.slice(0, 2), ['--browser', 'chrome']);
    assert.ok(all.some((a) => a.startsWith('mochaFile=') && a.includes('junit')));
    assert.ok(!all.includes('--spec'));
    const some = cypressArgs({ runDir: '/r/run', specs: ['jobs', 'cards.cy.ts'] });
    assert.equal(some.at(-1), 'cypress/e2e/showcase/jobs.cy.ts,cypress/e2e/showcase/cards.cy.ts');
  });
});

describe('showcase.mjs picks its specs', () => {
  it('runs every spec but login-off in the main stage, and login-off on its own stack start', () => {
    const all = ['auth', 'jobs', 'login-off', 'shell'];
    assert.deepEqual(stages(all, []), { main: ['auth', 'jobs', 'shell'], loginOff: true });
    assert.deepEqual(stages(all, ['jo', 'shell.cy.ts']), { main: ['jobs', 'shell'], loginOff: false });
    assert.deepEqual(stages(all, [LOGIN_OFF_SPEC]), { main: [], loginOff: true });
    assert.deepEqual(stages(all, ['nothing']), { main: [], loginOff: false });
  });

  it('finds the specs of the showcase folder, and login-off among them', async () => {
    const names = await specNames();
    assert.ok(names.includes('auth') && names.includes(LOGIN_OFF_SPEC), names.join(', '));
    assert.deepEqual(names, names.toSorted());
  });
});

describe('showcase.mjs keeps the last five runs', () => {
  const NAMES = ['2026-11-01T10-00-00Z', '2026-11-02T10-00-00Z', '2026-11-03T10-00-00Z', '2026-11-04T10-00-00Z', '2026-11-05T10-00-00Z', '2026-11-06T10-00-00Z', '2026-11-07T10-00-00Z'];

  /** A results folder: `full` and `subset` runs finished (pictures and a run.json), `hollow` ones not. */
  async function runs({ full = [], subset = [], hollow = [] }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'showcase-runs-'));
    const finish = async (name, specs) => {
      await mkdir(path.join(dir, name, 'shots'), { recursive: true });
      await writeFile(path.join(dir, name, 'run.json'), JSON.stringify({ specs }));
    };
    await Promise.all([...full.map((n) => finish(n, [])), ...subset.map((n) => finish(n, ['jobs']))]);
    await Promise.all(hollow.map((n) => mkdir(path.join(dir, n), { recursive: true })));
    return dir;
  }

  it('removes the oldest run folders and nothing else', async () => {
    const dir = await runs({ full: NAMES });
    try {
      await mkdir(path.join(dir, 'scratch'));
      assert.deepEqual(await runsIn(dir), NAMES);
      assert.deepEqual(await pruneRuns(dir), NAMES.slice(0, 2));
      assert.deepEqual((await readdir(dir)).toSorted(), [...NAMES.slice(2), 'scratch']);
      assert.deepEqual(await pruneRuns(dir), [], 'five or fewer: nothing to remove');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not count a run that never finished, never compares with it, and removes it', async () => {
    const hollow = '2026-11-09T10-00-00Z';
    const dir = await runs({ full: NAMES.slice(0, 5), hollow: [hollow] });
    try {
      await mkdir(path.join(dir, '2026-11-08T10-00-00Z', 'shots'), { recursive: true }); // pictures but no run.json: it died before it finished
      assert.deepEqual(await completeRuns(dir), NAMES.slice(0, 5));
      assert.equal(await previousRun(dir, '2026-11-10T10-00-00Z'), NAMES[4], 'the newest finished run, not a newer one that did not finish');
      assert.deepEqual((await pruneRuns(dir)).toSorted(), ['2026-11-08T10-00-00Z', hollow], 'the unfinished folders go and the five good runs stay');
      assert.deepEqual(await runsIn(dir), NAMES.slice(0, 5));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never prunes the run in progress, even when every state failed before a picture (raw/ and no shots/)', async () => {
    const current = '2026-11-10T10-00-00Z';
    const dir = await runs({ full: NAMES.slice(0, 5) });
    try {
      // Every state failed: Cypress left only failure screenshots in raw/, and the index has made no shots/ folder.
      await mkdir(path.join(dir, current, 'raw', 'jobs.cy.ts'), { recursive: true });
      await writeFile(path.join(dir, current, 'raw', 'jobs.cy.ts', 'a test (failed).png'), '');
      await writeFile(path.join(dir, current, 'run.json'), JSON.stringify({ specs: [] }));
      assert.deepEqual(await pruneRuns(dir, 5, current), [], 'the current run and the five finished ones all stay');
      assert.deepEqual(await runsIn(dir), [...NAMES.slice(0, 5), current]);
      // Another unfinished folder is still cleared, and a run is not spared by name alone once it is no longer the current one.
      assert.deepEqual(await pruneRuns(dir), [current], 'without the name it is an unfinished folder like any other');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never takes a --spec run as the baseline: the latest earlier FULL run is what a run is compared with', async () => {
    const dir = await runs({ full: NAMES.slice(0, 3), subset: [NAMES[3], NAMES[5]] });
    try {
      assert.deepEqual(await describeRuns(dir), [
        { name: NAMES[0], subset: false },
        { name: NAMES[1], subset: false },
        { name: NAMES[2], subset: false },
        { name: NAMES[3], subset: true },
        { name: NAMES[5], subset: true },
      ]);
      assert.equal(await previousRun(dir, '2026-11-09T10-00-00Z'), NAMES[2], 'newer subset runs are skipped');
      assert.equal(await previousRun(dir, NAMES[2]), NAMES[1], 'a run is not its own baseline');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the five newest full runs and the five newest --spec runs on separate counts, so --spec runs never push a full run out', async () => {
    const subset = ['2026-11-11T10-00-00Z', '2026-11-12T10-00-00Z', '2026-11-13T10-00-00Z', '2026-11-14T10-00-00Z', '2026-11-15T10-00-00Z', '2026-11-16T10-00-00Z', '2026-11-17T10-00-00Z'];
    const dir = await runs({ full: NAMES.slice(0, 5), subset });
    try {
      const removed = await pruneRuns(dir);
      assert.deepEqual(removed.toSorted(), subset.slice(0, 2), 'only the two oldest subset runs go; all five full runs stay although seven newer subset runs exist');
      assert.deepEqual((await runsIn(dir)).filter((n) => NAMES.includes(n)), NAMES.slice(0, 5));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** A command runner that records what it was asked and answers by `script`; Docker is never touched. */
function fakeShell(script = {}) {
  const calls = [];
  const text = (cmd, args) => [cmd, ...args].join(' ');
  return {
    calls,
    text,
    run: async (cmd, args) => {
      calls.push(text(cmd, args));
      return { code: script.code?.(text(cmd, args)) ?? 0, output: script.output?.(text(cmd, args)) ?? '' };
    },
    exitCode: async (cmd, args, options) => {
      calls.push(text(cmd, args));
      return script.exit?.(text(cmd, args), options) ?? 0;
    },
  };
}

/** What a run needs besides the shell: a results folder, an e2e folder, nothing to wait for. */
async function sandbox() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'showcase-main-'));
  return { dir, results: path.join(dir, 'results'), e2e: path.join(dir, 'e2e'), ready: async () => undefined, portIsFree: async () => true };
}

/** Resolves once the shell has been asked for a command with `word` in it. */
async function untilCalled(sh, word) {
  if (sh.calls.some((c) => c.includes(word))) return;
  await new Promise((resolve) => setImmediate(resolve));
  await untilCalled(sh, word);
}

const downs = (sh) => sh.calls.filter((c) => c.includes('-p aim-showcase down'));

describe('showcase.mjs leaves nothing behind', () => {
  it('takes the stack down and keeps no run folder when the start fails', async () => {
    const box = await sandbox();
    try {
      const sh = fakeShell({ exit: (c) => (c.includes('up -d --build --wait') ? 1 : 0) });
      await assert.rejects(main([], {}, { ...box, sh, signals: new EventEmitter() }), /docker compose up failed/);
      assert.equal(downs(sh).length, 2, 'the first, before the start, and one after the failure');
      assert.deepEqual(await runsIn(box.results), [], 'no empty run folder to be kept or compared with');
    } finally {
      await rm(box.dir, { recursive: true, force: true });
    }
  });

  it('takes the stack down when Ctrl-C arrives mid-run, and ends with 130', async () => {
    const box = await sandbox();
    try {
      let stop;
      const exited = new Promise((resolve) => {
        stop = resolve;
      });
      const sh = fakeShell({ exit: (c) => (c.includes('cypress.mjs') ? new Promise(() => undefined) : 0) });
      const signals = new EventEmitter();
      const running = main([], {}, { ...box, sh, signals, exit: stop });
      running.catch(() => undefined);
      await untilCalled(sh, 'cypress.mjs');
      assert.equal(downs(sh).length, 1, 'only the start-up down so far');
      signals.emit('SIGINT');
      assert.equal(await exited, 130);
      assert.equal(downs(sh).length, 2, 'the stack was taken down on the signal');
    } finally {
      await rm(box.dir, { recursive: true, force: true });
    }
  });

  it('still ends with 130, and says so, when taking the stack down fails on Ctrl-C (the failure is not an unhandled rejection)', async () => {
    const box = await sandbox();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const error = mock.method(console, 'error', () => undefined);
    try {
      let stop;
      const exited = new Promise((resolve) => {
        stop = resolve;
      });
      let downsAsked = 0;
      const sh = fakeShell({
        exit: (c) => {
          if (c.includes('cypress.mjs')) return new Promise(() => undefined);
          if (c.includes('-p aim-showcase down')) {
            downsAsked += 1;
            // The first is the start-up down; the signal's is the second.
            if (downsAsked === 2) return Promise.reject(new Error('docker is gone'));
          }
          return 0;
        },
      });
      const signals = new EventEmitter();
      main([], {}, { ...box, sh, signals, exit: stop }).catch(() => undefined);
      await untilCalled(sh, 'cypress.mjs');
      signals.emit('SIGINT');
      assert.equal(await exited, 130);
      // An unhandled rejection is raised after the microtasks that follow.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
      assert.match(String(error.mock.calls.map((c) => c.arguments[0]).join('\n')), /could not take the stack down: docker is gone/);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      error.mock.restore();
      await rm(box.dir, { recursive: true, force: true });
    }
  });

  it('takes the stack down when a stage throws', async () => {
    const box = await sandbox();
    try {
      const sh = fakeShell({ exit: (c) => (c.includes('cypress.mjs') ? Promise.reject(new Error('cypress could not start')) : 0) });
      await assert.rejects(main([], {}, { ...box, sh, signals: new EventEmitter() }), /cypress could not start/);
      assert.equal(downs(sh).length, 2);
      assert.deepEqual(await runsIn(box.results), [], 'the run folder held nothing, so it is gone');
    } finally {
      await rm(box.dir, { recursive: true, force: true });
    }
  });

  it('with --keep leaves the stack up and does not run the visual pass, which empties ./e2e', async () => {
    const box = await sandbox();
    try {
      const sh = fakeShell({
        exit: async (c, options) => {
          // Cypress wrote a picture.
          if (c.includes('cypress.mjs')) await mkdir(path.join(options.env.AIM_SHOWCASE_DIR, 'shots', 'a', 'b'), { recursive: true });
          return 0;
        },
      });
      const code = await main(['--keep', '--no-build'], {}, { ...box, sh, signals: new EventEmitter() });
      assert.equal(code, 0);
      assert.equal(downs(sh).length, 1, 'only the one before the start');
      assert.ok(!sh.calls.some((c) => c.includes('-p aim-e2e-showcase up')), 'no e2e stack for the visual pass');
      assert.equal(sh.calls.filter((c) => c.includes('rm -rf /e2e/config')).length, 1, './e2e was emptied once, at the start');
    } finally {
      await rm(box.dir, { recursive: true, force: true });
    }
  });

  it('refuses to empty ./e2e while a stack that mounts it is up', async () => {
    const sh = fakeShell({ output: (c) => (c.includes('-p aim-e2e ps -q') ? 'abc123\n' : '') });
    await assert.rejects(assertE2eFree(sh), /aim-e2e is up and has \.\/e2e mounted/);
    const free = fakeShell();
    await assertE2eFree(free);
    assert.equal(free.calls.length, 3, 'each project that mounts it was asked');
  });

  it('fails closed: a compose error is not "nothing is up", and ./e2e is not emptied', async () => {
    const broken = fakeShell({ code: (c) => (c.includes('-p aim-e2e ps -q') ? 1 : 0) });
    await assert.rejects(assertE2eFree(broken), /could not tell whether the compose project aim-e2e is up \(docker compose ps exited 1\)/);
    const box = await sandbox();
    try {
      const sh = fakeShell({ code: (c) => (c.includes('ps -q') ? 1 : 0) });
      await assert.rejects(main(['--no-build'], {}, { ...box, sh, signals: new EventEmitter() }), /could not tell whether/);
      assert.ok(!sh.calls.some((c) => c.includes('rm -rf')), 'nothing was deleted');
    } finally {
      await rm(box.dir, { recursive: true, force: true });
    }
  });

  it('asks each project with the compose files that define it', async () => {
    const sh = fakeShell();
    await assertE2eFree(sh);
    assert.ok(sh.calls.some((c) => c.includes('-f docker-compose.e2e.yml -p aim-e2e ps -q')));
    assert.ok(sh.calls.some((c) => c.includes('-f docker-compose.demo.yml -f docker-compose.demo.hooks.yml -p aim-showcase ps -q')));
  });

  it('takes the visual pass e2e stack down when Ctrl-C arrives during it, and ends with 130', async () => {
    const box = await sandbox();
    try {
      let stop;
      const exited = new Promise((resolve) => {
        stop = resolve;
      });
      const sh = fakeShell({
        exit: async (c, options) => {
          if (c.includes('cypress.mjs') && options.env?.AIM_SHOWCASE_DIR !== undefined) await mkdir(path.join(options.env.AIM_SHOWCASE_DIR, 'shots', 'a', 'b'), { recursive: true });
          // The accessibility specs are what the visual pass runs: they never finish.
          if (c.includes('cypress/e2e/a11y')) return new Promise(() => undefined);
          return 0;
        },
      });
      const signals = new EventEmitter();
      main([], {}, { ...box, sh, signals, exit: stop }).catch(() => undefined);
      await untilCalled(sh, 'cypress/e2e/a11y');
      const e2eDowns = () => sh.calls.filter((c) => c.includes('-p aim-e2e-showcase down'));
      assert.equal(e2eDowns().length, 0, 'the e2e stack is up and nothing has taken it down yet');
      signals.emit('SIGINT');
      assert.equal(await exited, 130);
      assert.equal(e2eDowns().length, 1, 'the signal took the visual pass stack down, which the process ending would have skipped');
      assert.equal(downs(sh).length, 2, 'the showcase stack came down after its stages, before the visual pass; nothing more to do for it');
    } finally {
      await rm(box.dir, { recursive: true, force: true });
    }
  });

  it('does not empty ./e2e when the start finds such a stack', async () => {
    const box = await sandbox();
    try {
      const sh = fakeShell({ output: (c) => (c.includes('-p aim-e2e-showcase ps -q') ? 'abc123' : '') });
      await assert.rejects(main(['--no-build'], {}, { ...box, sh, signals: new EventEmitter() }), /aim-e2e-showcase is up/);
      assert.ok(!sh.calls.some((c) => c.includes('rm -rf')), 'nothing was deleted');
    } finally {
      await rm(box.dir, { recursive: true, force: true });
    }
  });
});

describe('the showcase never runs in a gate (D29, D36: "i never want to run it on jenkins")', () => {
  it('is no part of preflight, preflight:linux, preflight:image or any Jenkinsfile', async () => {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    for (const name of Object.keys(pkg.scripts).filter((n) => n.startsWith('preflight'))) {
      assert.ok(!/showcase/i.test(pkg.scripts[name]), `package.json "${name}" mentions the showcase`);
    }
    assert.equal(pkg.scripts.showcase, 'node scripts/showcase.mjs');
    // A script under another name that runs the showcase (a `ci:visual` a Jenkinsfile calls by that name) would pass the loop above.
    const others = Object.entries(pkg.scripts).filter(([name, command]) => name !== 'showcase' && /showcase/i.test(command));
    assert.deepEqual(others, [], 'no package script but `showcase` runs the showcase');
    const gates = (await readdir(ROOT)).filter((n) => n.startsWith('Jenkinsfile'));
    assert.ok(gates.includes('Jenkinsfile'), 'the Jenkinsfile is where it was looked for');
    for (const name of [...gates, ...(await readdir(path.join(ROOT, 'scripts'))).filter((n) => n.startsWith('preflight') && n.endsWith('.mjs')).map((n) => `scripts/${n}`)]) {
      const text = await readFile(path.join(ROOT, name), 'utf8');
      assert.ok(!/showcase/i.test(text), `${name} mentions the showcase`);
    }
  });

  it('keeps its specs out of the push run and the nightly lanes', async () => {
    const config = await readFile(path.join(ROOT, 'apps', 'web', 'cypress.config.ts'), 'utf8');
    assert.match(config, /excludeSpecPattern: nightly \|\| showcase \? \[\] : \['cypress\/e2e\/nightly\/\*\*', 'cypress\/e2e\/showcase\/\*\*'\]/);
    assert.match(config, /if \(showcase\) return 'cypress\/e2e\/showcase\/\*\*\/\*\.cy\.ts'/);
  });

  it('keeps its overlay and its stack folders out of the production image', async () => {
    const ignore = await readFile(path.join(ROOT, '.dockerignore'), 'utf8');
    assert.match(ignore, /docker-compose\.demo\*\.yml/);
    assert.match(ignore, /^e2e$/m);
  });
});
