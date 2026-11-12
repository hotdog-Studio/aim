import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { COMPOSE_FILES, LOGIN_OFF_SPEC, PORTS, PROJECT, ROOT, composeArgs, cypressArgs, cypressEnv, parseArgs, pruneRuns, runName, runsIn, showcaseAt, specNames, stackEnv, stages } from './showcase.mjs';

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
  it('removes the oldest run folders and nothing else', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'showcase-runs-'));
    try {
      const names = ['2026-11-01T10-00-00Z', '2026-11-02T10-00-00Z', '2026-11-03T10-00-00Z', '2026-11-04T10-00-00Z', '2026-11-05T10-00-00Z', '2026-11-06T10-00-00Z', '2026-11-07T10-00-00Z'];
      await Promise.all([...names, 'scratch'].map((n) => mkdir(path.join(dir, n))));
      assert.deepEqual(await runsIn(dir), names);
      assert.deepEqual(await pruneRuns(dir), names.slice(0, 2));
      assert.deepEqual((await readdir(dir)).toSorted(), [...names.slice(2), 'scratch']);
      assert.deepEqual(await pruneRuns(dir), [], 'five or fewer: nothing to remove');
    } finally {
      await rm(dir, { recursive: true, force: true });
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
