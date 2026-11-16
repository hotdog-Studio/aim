// Tests for scripts/ci-images-base.mjs, the Windows stage's choice of its base image by what the shipped programs import: the candidate order, the disk
// check before a pull, the live pull (its lines, its heartbeat, its bound, its single retry), the listing container, the first candidate that has every needed DLL
// winning, a rejected candidate removed only when this build pulled it, and the table. Docker, the disk, the clock and the container are fakes
// (scripts/pull-fixture.mjs); nothing here needs Windows. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  BaseCheckError,
  DiskError,
  PULL_BOUND_MS,
  PULL_RETRY_MIN_MS,
  STAGE_BOUND_MINUTES,
  STEP_MINUTES,
  WORST_CASE_MARGIN,
  assess,
  chooseBase,
  freeSpace,
  listingArgs,
  loadBases,
  parseListing,
  readChosenBase,
  renderTable,
  shippedNeeds,
  shippedPrograms,
  streamPull,
  worstCaseMinutes,
} from './ci-images-base.mjs';
import { fakePe } from './pe-fixture.mjs';
import { neededDlls } from './pe-imports.mjs';
import { fakeClock, fakeSpawn } from './pull-fixture.mjs';

const SERVER = 'mcr.microsoft.com/windows/server:ltsc2025';
const CLIENT = 'mcr.microsoft.com/windows:ltsc2019';
const NAME = 'aim-ci-win-abcdef12';
const RUN_FLAGS = ['--isolation=hyperv', '--memory=2g'];
const WORKSPACE = 'C:\\ci-agent\\work\\aim';
const MIN = 60_000;
const bases = loadBases();
const needed = new Map([['gdi32.dll', ['ffmpeg.exe', 'cpfind.exe', 'enfuse.exe', 'pto_gen.exe']], ['glu32.dll', ['cpfind.exe']], ['kernel32.dll', ['enfuse.exe']]]);
const wanted = new Map([['late.dll', ['ffmpeg.exe']]]);

/** What `cmd /c dir /b ...` prints in the container: System32's names, the separator, the .NET Framework 4 folder's names, END. */
const listing = ({ system = [], dotnet = true } = {}) =>
  [...system, 'mscoree.dll', '----', ...(dotnet ? ['clr.dll', 'mscorlib.dll'] : []), 'END'].join('\r\n');

/**
 * A docker with an engine's memory: images that are on the agent, what a pull adds, what each base lists in its container, the free space (a pull takes
 * `size` of it) and every call, in order. `pullFails` maps a base to how many pulls of it fail quickly; `plans` maps a base to a queue of scripted pulls (see
 * scripts/pull-fixture.mjs; a plan without `end` hangs until the pull's bound ends it); `startFails` maps a base to how its container fails: 'refusal'
 * (the daemon refuses, as for the client-host refusal), 'timeout' or 'crash' (a failure that has no daemon sentence in it).
 * Errors are shaped like the real runner's: a call made WITHOUT `both: true` can only say "Command failed: docker ..." (docker's stderr goes to the build log, not
 * to the error), a call with it says "docker <verb> exited N: <the daemon's first line>" (scripts/ci-images.mjs runTool); a timeout is spawnSync's own.
 * The pull is not a `run` call: it is a child process (`spawn`), as in production, on a clock that only the test moves.
 */
const EXIT = { run: 125 };
const failure = (verb, text, { both }, ref) => new Error(both ? `docker ${verb} exited ${EXIT[verb]}: ${text}` : `Command failed: docker ${verb} ${ref}`);
const REFUSAL = 'Error response from daemon: container x encountered an error during CreateContainer: The operating system of the container does not match the operating system of the host. (0xc0370101)';

/** How a base's listing container ends: the listing, or the failure the world was told to make. */
function listingOf(ref, how, lists, opts) {
  if (how === 'refusal') throw failure('run', `docker: ${REFUSAL}`, opts, ref);
  if (how === 'oom') throw failure('run', 'docker: Error response from daemon: hcs::CreateComputeSystem x: not enough memory resources are available to process this command.', opts, ref);
  if (how === 'timeout') throw Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' });
  if (how === 'crash') throw new Error('docker run exited 1: the container command failed');
  return lists[ref];
}

function world({ present = [], lists = {}, free = 100e9, pullFails = {}, plans = {}, startFails = {}, size = 15e9, info = 'C:\\ProgramData\\docker\n' } = {}) {
  const images = new Set(present);
  const calls = [];
  const spawns = [];
  const state = { free };
  const clock = fakeClock();
  const plan = (args) => {
    const ref = args[1];
    const queued = plans[ref]?.shift();
    if (queued !== undefined) return queued;
    if ((pullFails[ref] ?? 0) > 0) {
      pullFails[ref] -= 1;
      return { err: [[500, `Error response from daemon: pull access denied for ${ref}\n`]], end: [600, 1] };
    }
    return {
      out: [[1000, 'a1b2c3: Pulling fs layer\n'], [2000, 'a1b2c3: Pull complete\n'], [2500, `Status: Downloaded newer image for ${ref}\n`]],
      end: [3000, 0],
      done: () => {
        images.add(ref);
        state.free -= size;
      },
    };
  };
  const run = (args, opts = {}) => {
    calls.push({ args, opts });
    const [verb, sub] = args;
    if (verb === 'info') return typeof info === 'function' ? info(opts) : info;
    if (verb === 'system' && sub === 'df') return 'TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE\nImages          2         1         9.1GB     4.2GB (46%)\n';
    if (verb === 'image' && sub === 'ls') return 'REPOSITORY   TAG   IMAGE ID   CREATED   SIZE\n';
    if (verb === 'run') return listingOf(args[args.indexOf('cmd') - 1], startFails[args[args.indexOf('cmd') - 1]], lists, opts);
    if (verb === 'image' && sub === 'inspect' && !images.has(args.at(-1))) throw new Error('No such image');
    if (verb === 'image' && sub === 'rm') images.delete(args[2]);
    if (verb === 'image' && args.includes('{{.Size}}')) return '6700000000\n';
    if (verb === 'image') return 'sha256:x';
    throw new Error(`unexpected docker call: ${args.join(' ')}`);
  };
  const spawn = fakeSpawn({ clock, plan, calls: spawns });
  return { run, calls, spawns, images, state, clock, spawn, verbs: () => calls.map((c) => c.args.slice(0, 2).join(' ')) };
}

/** `chooseBase`'s dependencies over a world. */
function deps(w, over = {}) {
  const logged = [];
  const removed = [];
  return {
    ...bases,
    needed,
    wanted,
    run: w.run,
    statfs: () => ({ bsize: 1, bavail: w.state.free }),
    log: (line) => logged.push(line),
    name: NAME,
    runFlags: RUN_FLAGS,
    removeContainer: ({ name }) => removed.push(name),
    spawn: w.spawn,
    timers: w.clock.timers,
    workspace: WORKSPACE,
    logged,
    removed,
    ...over,
  };
}

const full = ['gdi32.dll', 'glu32.dll', 'kernel32.dll', 'late.dll'];
const gdiOnly = ['gdi32.dll', 'kernel32.dll'];

/** What `chooseBase` resolves to, with the world's clock driven; a rejection is the promise's own. */
const choose = (w, d) => w.clock.drive(chooseBase(d));
/** The pull attempts the world saw. */
const pullsOf = (w) => w.spawns.filter((s) => s.args[0] === 'pull');

describe('the candidate list', () => {
  it('is one file, first the Windows Server base, then the Windows image, each with sizes and a disk threshold', () => {
    assert.deepEqual(bases.candidates.map((c) => c.ref), [SERVER, CLIENT]);
    for (const c of bases.candidates) {
      assert.ok(c.minFreeGB > c.compressedGB * 2, `${c.ref}: the threshold is more than twice the compressed size`);
      // Jenkins build 8 measured the pull of the 6.7 GB base at 21.8 GB of the drive at its peak (3.25 times): the threshold must clear that peak with the build's 3 GB and 5 GB of margin
      assert.ok(c.minFreeGB >= c.compressedGB * 3.25 + 8, `${c.ref}: ${c.minFreeGB} GB is below 3.25 times ${c.compressedGB} GB plus 8`);
    }
    assert.ok(bases.buildFreeGB > 0);
    assert.ok(bases.installedByDockerfile instanceof RegExp);
    for (const name of ['vcruntime140.dll', 'vcruntime140_1.dll', 'vcruntime140_threads.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_atomic_wait.dll', 'msvcp140_codecvt_ids.dll', 'concrt140.dll', 'vcamp140.dll', 'vccorlib140.dll', 'vcomp140.dll']) {
      assert.ok(bases.installedByDockerfile.test(name), `${name} is part of the Visual C++ family the Dockerfile installs`);
    }
    for (const name of ['kernel32.dll', 'ucrtbase.dll', 'msvcrt.dll', 'vcruntime140x.dll', 'msvcp140.dll.exe', 'gdi32.dll', 'vcomp.dll']) {
      assert.ok(!bases.installedByDockerfile.test(name), `${name} is not`);
    }
  });

  it('refuses a file with no candidate, a name that is not a Microsoft Windows image, or no thresholds', () => {
    const load = (json) => loadBases('x.json', () => JSON.stringify(json));
    const ok = { candidates: [{ ref: SERVER, compressedGB: 1, minFreeGB: 5 }], buildFreeGB: 5, installedByDockerfile: '^vc' };
    assert.equal(load(ok).candidates.length, 1);
    assert.throws(() => load({ ...ok, candidates: [] }), /lists no candidate/);
    assert.throws(() => load({ ...ok, candidates: [{ ref: 'docker.io/library/alpine:3', compressedGB: 1, minFreeGB: 5 }] }), /not a Microsoft Container Registry Windows image/);
    assert.throws(() => load({ ...ok, candidates: [{ ref: SERVER, compressedGB: 1 }] }), /with sizes/);
    assert.throws(() => load({ ...ok, buildFreeGB: undefined }), /buildFreeGB/);
    assert.throws(() => load({ ...ok, buildFreeGB: 0 }), /buildFreeGB/);
    assert.throws(() => load({ ...ok, installedByDockerfile: undefined }), /installedByDockerfile pattern/);
    assert.ok(load(ok).installedByDockerfile.test('vcruntime140.dll'));
  });
});

describe('what a container lists', () => {
  it('is one short Hyper-V container, removed when it ends, named in the check container family, that lists System32 and the .NET Framework 4 folder', () => {
    const args = listingArgs({ ref: SERVER, name: NAME, runFlags: RUN_FLAGS });
    assert.deepEqual(args.slice(0, 4), ['run', '--rm', '--name', NAME]);
    assert.ok(args.includes('--isolation=hyperv'));
    assert.deepEqual(args.slice(-3, -1), ['cmd', '/c']);
    assert.match(args.at(-1), /dir \/b C:\\Windows\\System32 & echo ---- & dir \/b C:\\Windows\\Microsoft\.NET\\Framework64\\v4\.0\.30319 2>nul & echo END$/);
    assert.equal(args.at(-4), SERVER);
    assert.match(NAME, /^aim-ci-win-[0-9a-f]{8}$/);
  });

  it('is read as two sets of lower-case names; an answer without its end marker is refused', () => {
    const parsed = parseListing(`GDI32.dll\r\nkernel32.DLL\r\nmscoree.dll\r\n---- \r\nCLR.dll\r\nEND \r\n`);
    assert.deepEqual([...parsed.system].sort(), ['gdi32.dll', 'kernel32.dll', 'mscoree.dll']);
    assert.deepEqual([...parsed.dotnet], ['clr.dll']);
    assert.throws(() => parseListing('gdi32.dll\r\n----\r\nclr.dll'), /cut short/);
    assert.throws(() => parseListing('gdi32.dll'), /cut short/);
  });

  it('is judged: the needed names that are missing, the wanted ones, and whether the .NET Framework 4 CLR is there', () => {
    const verdict = assess({ needed, wanted, listing: parseListing(listing({ system: gdiOnly, dotnet: false })) });
    assert.deepEqual(verdict, { missingNeeded: ['glu32.dll'], missingWanted: ['late.dll'], dotnet: false });
    assert.deepEqual(assess({ needed, wanted, listing: parseListing(listing({ system: full })) }), { missingNeeded: [], missingWanted: [], dotnet: true });
  });
});

describe('choosing the base', () => {
  it('tries the candidates in order and takes the first with every needed DLL: the first one when it has them, and the second is never touched', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    const chosen = await choose(w, d);
    assert.equal(chosen.ref, SERVER);
    assert.deepEqual(w.verbs(), ['system df', 'image ls', 'image inspect', 'info --format', 'run --rm']);
    assert.deepEqual(pullsOf(w).map((s) => s.args), [['pull', SERVER]]);
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)));
    assert.ok(w.images.has(SERVER), 'the chosen base stays on the agent');
    assert.ok(d.logged.some((l) => l === `base check: ${SERVER} has every DLL the shipped programs need`));
  });

  it('a candidate missing a needed DLL is rejected in words with its names, removed because this build pulled it, and the next one is tried', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    const chosen = await choose(w, d);
    assert.equal(chosen.ref, CLIENT);
    assert.ok(d.logged.includes(`base check: ${SERVER} is missing 1 DLL(s) the shipped programs need: glu32.dll`));
    assert.ok(w.calls.some((c) => c.args.join(' ') === `image rm ${SERVER}`), 'the rejected base is removed by name');
    assert.ok(!w.calls.some((c) => c.args.join(' ') === `image rm ${CLIENT}`));
    assert.deepEqual(chosen.results.map((r) => [r.ref, r.ok, r.pulledByUs]), [[SERVER, false, true], [CLIENT, true, true]]);
    const table = d.logged.filter((l) => l.startsWith('base candidates:')).at(-1);
    assert.match(table, /glu32\.dll .*MISSING +present/);
    assert.match(table, /gdi32\.dll .*present +present/);
  });

  it('a rejected candidate that was on the agent before this build is NOT removed', async () => {
    const w = world({ present: [SERVER], lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    assert.equal((await choose(w, d)).ref, CLIENT);
    assert.ok(!w.calls.some((c) => c.args.join(' ') === `image rm ${SERVER}`));
    assert.ok(!pullsOf(w).some((s) => s.args[1] === SERVER), 'and it is not pulled again');
    assert.ok(w.images.has(SERVER));
    assert.ok(d.logged.some((l) => l.includes('already on the agent, not pulled')));
  });

  it('no candidate satisfies: it throws with the whole table (every needed DLL, each candidate, present or MISSING) and has removed what it pulled', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: ['kernel32.dll'] }) } });
    await assert.rejects(choose(w, deps(w)), (error) => {
      assert.match(error.message, /none of the candidate bases has every system DLL the shipped programs need/);
      assert.match(error.message, /windows\/server:ltsc2025 +windows:ltsc2019/);
      assert.match(error.message, /gdi32\.dll .*present +MISSING/);
      assert.match(error.message, /glu32\.dll .*MISSING +MISSING/);
      assert.match(error.message, /late\.dll .*wanted, delay-load.*MISSING +MISSING/);
      assert.match(error.message, /\.NET Framework 4 CLR .*present +present/);
      return true;
    });
    assert.deepEqual([...w.images], [], 'both rejected bases were pulled by this build and are gone');
  });

  it('a pull that fails quickly is tried once more with what is left of its bound; the second attempt\'s success goes on as if nothing happened', async () => {
    const w = world({ pullFails: { [SERVER]: 1 }, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    assert.equal((await choose(w, d)).ref, SERVER);
    assert.equal(pullsOf(w).length, 2);
    assert.ok(d.logged.some((l) => /^base check: pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 failed \(Error response from daemon: pull access denied.*\); trying once more \(150\.0 min of its 150-minute bound are left\)$/.test(l)));
  });

  it('a pull that fails twice ends the STAGE with the daemon\'s words, keeps what was pulled and never moves on to the next base (the network must not decide the base)', async () => {
    const w = world({ pullFails: { [SERVER]: 2 }, lists: { [CLIENT]: listing({ system: full }) } });
    await assert.rejects(choose(w, deps(w)), (error) => {
      assert.ok(error instanceof BaseCheckError);
      assert.match(error.message, /^pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 failed twice, so the stage stops \(a failed pull says nothing about the base, and what was pulled is kept\): Error response from daemon: pull access denied for /);
      assert.ok(!error.message.includes('Command failed'), 'the reason is the daemon\'s sentence, not the command line');
      return true;
    });
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)) && !w.spawns.some((s) => s.args.includes(CLIENT)), 'the second base is never touched');
    assert.ok(!w.calls.some((c) => c.args[0] === 'image' && c.args[1] === 'rm'), 'nothing is removed');
  });

  it('a container the daemon refuses to create or start from a base on this host moves the check on, with the daemon\'s sentence (not "Command failed: docker run ..."); the base is KEPT, with its size, and the next base is tried', async () => {
    const w = world({ startFails: { [SERVER]: 'refusal' }, lists: { [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    const chosen = await choose(w, d);
    assert.equal(chosen.ref, CLIENT);
    const line = d.logged.find((l) => l.startsWith(`base check: ${SERVER} was refused by the engine on this host: `));
    assert.match(line, /Error response from daemon: container x encountered an error during CreateContainer: The operating system of the container does not match the operating system of the host\. \(0xc0370101\)/);
    assert.ok(!line.includes('Command failed'));
    assert.ok(!w.calls.some((c) => c.args.join(' ') === `image rm ${SERVER}`), 'a refused base is kept even though this build pulled it');
    assert.ok(w.images.has(SERVER));
    assert.ok(d.logged.includes(`base check: ${SERVER} is KEPT on the agent (6.7 GB on disk): a refusal by the engine says nothing against the base; free the space by hand with \`docker image rm ${SERVER}\` if it is not wanted`));
    assert.match(d.logged.find((l) => l.startsWith('base candidates:')), /not tested/);
    assert.ok(w.calls.filter((c) => c.args[0] === 'run').every((c) => c.opts.both === true), 'the listing runs with both streams so the daemon\'s words are what an error carries');
  });

  it('a refused base that was on the agent BEFORE this build does not read as one this build pulled: the advice says someone else may use it', async () => {
    const w = world({ present: [SERVER], startFails: { [SERVER]: 'refusal' }, lists: { [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    await choose(w, d);
    const line = d.logged.find((l) => l.startsWith(`base check: ${SERVER} is KEPT on the agent`));
    assert.match(line, /it was on the agent before this build, so something else may use it: remove it by hand \(`docker image rm .*`\) only if it is not wanted$/);
    assert.ok(!line.includes('free the space by hand'));
  });

  it('a listing container that times out or fails without a daemon sentence says nothing about the base: the stage stops and keeps the image', async () => {
    for (const how of ['timeout', 'crash']) {
      const w = world({ startFails: { [SERVER]: how }, lists: { [CLIENT]: listing({ system: full }) } });
      const d = deps(w);
      await assert.rejects(choose(w, d), (error) => error instanceof BaseCheckError && /failed in a way that says nothing about the base, so the stage stops/.test(error.message), how);
      assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)), how);
      assert.ok(!w.calls.some((c) => c.args[0] === 'image' && c.args[1] === 'rm'), how);
      assert.deepEqual(d.removed, [NAME, NAME], 'the container is removed by name before the listing and after it');
    }
  });

  it('a listing that was cut short stops the stage (it is not read as "everything is missing" and says nothing about the base)', async () => {
    const w = world({ lists: { [SERVER]: 'gdi32.dll\r\n----\r\nclr.dll', [CLIENT]: listing({ system: full }) } });
    await assert.rejects(choose(w, deps(w)), (error) => error instanceof BaseCheckError && /could not be read \(the container's listing is cut short.*says nothing about the base/.test(error.message));
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)));
  });

  it('refuses before the pull when the drive of Docker\'s data root has less than the threshold, saying the numbers, and pulls nothing', async () => {
    const w = world({ free: 12e9, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    await assert.rejects(choose(w, d), (error) => {
      assert.ok(error instanceof DiskError);
      assert.match(error.message, /only 12\.0 GB is free on the drive of C:\\ProgramData\\docker, and pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 \(6\.7 GB compressed\) needs at least 30 GB/);
      assert.match(error.message, /an estimate/);
      return true;
    });
    assert.equal(pullsOf(w).length, 0);
    assert.ok(d.logged.some((l) => l.startsWith('base check: free space on the drive of C:\\ProgramData\\docker') && l.includes('12.0 GB')));
  });

  it('a disk that is too full stops the stage even after a rejected candidate (the next pull is not tried)', async () => {
    const w = world({ free: 30e9, size: 15e9, lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: full }) } });
    await assert.rejects(choose(w, deps(w)), DiskError);
    assert.equal(pullsOf(w).length, 1);
  });

  it('prints the free space before and after each pull, so the first run gives real numbers', async () => {
    const w = world({ free: 80e9, size: 14e9, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    await choose(w, d);
    assert.ok(d.logged.some((l) => /free space on the drive of C:\\ProgramData\\docker before pulling .*: 80\.0 GB/.test(l)));
    assert.ok(d.logged.includes('base check: free space after the pull: 66.0 GB (the pull took 14.0 GB of the drive)'));
  });

  it('asks for the free space of the DRIVE ROOT, not of the data root (which an agent that is not an administrator cannot open), and a statfs that fails is said and the stage goes on', async () => {
    const asked = [];
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w, { statfs: (dir) => { asked.push(dir); return { bsize: 1, bavail: 80e9 }; } });
    await choose(w, d);
    assert.deepEqual([...new Set(asked)], ['C:\\']);

    const blind = world({ lists: { [SERVER]: listing({ system: full }) } });
    const e = deps(blind, { statfs: () => { throw Object.assign(new Error('EPERM: operation not permitted, statfs \'C:\\ProgramData\\docker\''), { code: 'EPERM' }); } });
    assert.equal((await choose(blind, e)).ref, SERVER, 'the base is pulled and chosen: an unreadable disk is no verdict on a base');
    assert.ok(e.logged.some((l) => /^base check: free space could not be read \(EPERM: operation not permitted.*\); pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 \(6\.7 GB compressed\) goes ahead without the disk check$/.test(l)));
    assert.ok(!e.logged.some((l) => l.includes('free space after the pull')));
  });

  it('a base already on the agent needs only the build\'s space; under it the stage stops, over it nothing is pulled', async () => {
    const lists = { [SERVER]: listing({ system: full }) };
    const low = world({ present: [SERVER], free: 3e9, lists });
    await assert.rejects(choose(low, deps(low)), /needs at least 5 GB/);
    const enough = world({ present: [SERVER], free: 9e9, lists });
    assert.equal((await choose(enough, deps(enough))).ref, SERVER);
    assert.equal(pullsOf(enough).length, 0);
  });

  it('the container is removed by name after the listing, as the sweep would (its name is in the check container family)', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    await choose(w, d);
    assert.deepEqual(d.removed, [NAME, NAME]);
    const run = w.calls.find((c) => c.args[0] === 'run');
    assert.equal(run.args[run.args.indexOf('--name') + 1], NAME);
    assert.ok(run.opts.timeoutMs > 0, 'bounded by a timeout');
  });

  it('a leftover container of the same name is removed BEFORE the listing container is started (so a name conflict cannot refuse a base), and again after it', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const events = [];
    const d = deps(w, { removeContainer: ({ name }) => events.push(`rm ${name}`), run: (args, opts) => { if (args[0] === 'run') events.push('run'); return w.run(args, opts); } });
    await choose(w, d);
    assert.deepEqual(events, [`rm ${NAME}`, 'run', `rm ${NAME}`]);
  });

  it('refuses a base without the .NET Framework 4 CLR: aim-helper.exe is the image\'s entry, so the image would not start there; the next candidate is tried (Task WINSTOP)', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: full, dotnet: false }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    assert.equal((await choose(w, d)).ref, CLIENT);
    assert.ok(d.logged.includes(`base check: ${SERVER} has no .NET Framework 4 CLR: aim-helper.exe, the image's entry (its CMD), cannot start there, so the image would not start`), d.logged.join('\n'));
    assert.ok(!d.logged.some((l) => /not a failure of the image|AIM goes on without it/.test(l)));
    const table = d.logged.findLast((l) => l.startsWith('base candidates:'));
    assert.match(table, /\.NET Framework 4 CLR {2}\(needed: aim-helper\.exe, the image's entry\) +MISSING +present/);
  });

  it('fails the stage when no candidate has the CLR, saying the entry needs it', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: full, dotnet: false }), [CLIENT]: listing({ system: full, dotnet: false }) } });
    await assert.rejects(choose(w, deps(w)), /none of the candidate bases has every system DLL the shipped programs need and the \.NET Framework 4 CLR the image's entry runs on/);
  });
});

describe('the pull is visible and has one bound (R1161)', () => {
  /** A pull that says one line at 1 s and then nothing for as long as the test wants, ending (or not) at `endMs`. */
  const quiet = (endMs, code = 0, done = undefined) => ({ out: [[1000, 'a1b2c3: Pulling fs layer\n']], end: endMs === undefined ? undefined : [endMs, code], done });

  it('shows every line docker prints, on either stream, with the minutes since the pull began (a line cut in two chunks is one line, a redrawn one is split)', async () => {
    const clock = fakeClock();
    const calls = [];
    const plan = () => ({
      out: [[1000, 'a1b2c3: Pulling fs'], [1500, ' layer\r\nd4e5f6: Wait'], [2000, 'ing\n\n'], [90_000, 'a1b2c3: Pull complete\n']],
      err: [[61_000, 'warning: the registry is slow\n']],
      end: [100_000, 0],
    });
    const lines = [];
    const result = await clock.drive(streamPull({ ref: SERVER, spawn: fakeSpawn({ clock, plan, calls }), timers: clock.timers, log: (l) => lines.push(l), boundMs: PULL_BOUND_MS }));
    assert.deepEqual(calls.map((c) => [c.command, c.args]), [['docker', ['pull', SERVER]]]);
    assert.deepEqual(lines, [
      'base check: docker pull [+0.0 min]: a1b2c3: Pulling fs layer',
      'base check: docker pull [+0.0 min]: d4e5f6: Waiting',
      'base check: docker pull [+1.0 min]: warning: the registry is slow',
      'base check: docker pull [+1.5 min]: a1b2c3: Pull complete',
    ]);
    assert.equal(result.afterMs, 100_000);
  });

  it('says so at least every 5 minutes when docker is silent, with the last thing it said and what the pull has taken of the drive; a docker line resets the quiet', async () => {
    const clock = fakeClock();
    let free = 80e9;
    const plan = () => ({ ...quiet(14 * MIN), out: [[1000, 'a1b2c3: Pulling fs layer\n'], [8 * MIN, 'a1b2c3: Download complete\n']] });
    const lines = [];
    const progress = () => {
      free -= 3e9;
      return `${(free / 1e9).toFixed(1)} GB free on the drive`;
    };
    await clock.drive(streamPull({ ref: SERVER, spawn: fakeSpawn({ clock, plan }), timers: clock.timers, log: (l) => lines.push(l), boundMs: PULL_BOUND_MS, progress }));
    const beats = lines.filter((l) => l.includes('still running'));
    assert.deepEqual(beats, [
      'base check: docker pull [+5.0 min]: still running; nothing from docker for 5.0 min; its last line was "a1b2c3: Pulling fs layer"; 77.0 GB free on the drive',
      'base check: docker pull [+13.0 min]: still running; nothing from docker for 5.0 min; its last line was "a1b2c3: Download complete"; 74.0 GB free on the drive',
    ]);
    assert.ok(lines.some((l) => l.includes('[+8.0 min]: a1b2c3: Download complete')));
    const stamps = lines.map((l) => Number(/\[\+([\d.]+) min\]/.exec(l)[1]));
    assert.ok(stamps.every((t, i) => i === 0 || t - stamps[i - 1] <= 5), 'no gap of more than 5 minutes between two lines');
  });

  it('says that docker has printed nothing yet when a pull is silent from the start', async () => {
    const clock = fakeClock();
    const lines = [];
    await clock.drive(streamPull({ ref: SERVER, spawn: fakeSpawn({ clock, plan: () => ({ end: [6 * MIN, 0] }) }), timers: clock.timers, log: (l) => lines.push(l), boundMs: PULL_BOUND_MS }));
    assert.deepEqual(lines, ['base check: docker pull [+5.0 min]: still running; nothing from docker for 5.0 min; it has printed nothing yet']);
  });

  it('a pull that runs into its bound ends the docker client and the stage, says WHICH bound it was and what docker said last, keeps the image list as it was, and is NOT tried again', async () => {
    const w = world({ plans: { [SERVER]: [quiet(undefined), quiet(3000)] }, lists: { [SERVER]: listing({ system: full }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    await assert.rejects(choose(w, d), (error) => {
      assert.ok(error instanceof BaseCheckError);
      assert.match(error.message, /^pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 ran into the PULL's own bound of 150 minutes \(the bound of one pull, in scripts\/ci-images-base\.mjs; the stage's timeout did not end it\), 150\.0 min after the pull began; docker's last line was "a1b2c3: Pulling fs layer"\./);
      assert.match(error.message, /Docker documents no way to keep it/);
      assert.match(error.message, /It is not tried again in this run/);
      return true;
    });
    const pulls = pullsOf(w);
    assert.equal(pulls.length, 1, 'no second attempt');
    assert.ok(pulls[0].killed);
    assert.equal(pulls[0].killedAt, 150 * MIN);
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)));
    assert.ok(!w.calls.some((c) => c.args[0] === 'image' && c.args[1] === 'rm'));
  });

  it('a first attempt that fails after 30 minutes gets the 120 that remain, and the second runs into the SAME bound: 150 minutes for the whole pull, not per attempt', async () => {
    const first = { out: [[1000, 'a1b2c3: Pulling fs layer\n']], err: [[30 * MIN, 'Error response from daemon: net/http: TLS handshake timeout\n']], end: [30 * MIN + 10, 1] };
    const w = world({ plans: { [SERVER]: [first, quiet(undefined)] }, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    await assert.rejects(choose(w, d), (error) => error instanceof BaseCheckError && /ran into the PULL's own bound of 150 minutes .*, 150\.0 min after the pull began/.test(error.message));
    assert.equal(pullsOf(w).length, 2);
    assert.equal(pullsOf(w)[1].killedAt, 150 * MIN);
    assert.ok(d.logged.some((l) => l.endsWith('trying once more (120.0 min of its 150-minute bound are left)')));
  });

  it('a failure with less than HALF of the bound left (under 75 minutes) is not retried, because a second attempt that short could not finish a pull; it stops with the FIRST error and says the numbers', async () => {
    const late = { err: [[76 * MIN, 'Error response from daemon: unexpected EOF\n']], end: [76 * MIN + 10, 1] };
    const w = world({ plans: { [SERVER]: [late] }, lists: { [SERVER]: listing({ system: full }) } });
    await assert.rejects(choose(w, deps(w)), (error) => {
      assert.ok(error instanceof BaseCheckError);
      assert.match(error.message, /^pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 failed after 76\.0 min \(Error response from daemon: unexpected EOF\) and only 74\.0 min of the pull's 150-minute bound remain, less than the 75 minutes a second attempt is given at least \(it could not finish\), so it is not tried again and the stage stops with this first error/);
      return true;
    });
    assert.equal(pullsOf(w).length, 1);
  });

  it('a failure with 75 minutes or more of the bound left is retried, with exactly what is left', async () => {
    const early = { err: [[74 * MIN, 'Error response from daemon: unexpected EOF\n']], end: [74 * MIN + 10, 1] };
    const w = world({ plans: { [SERVER]: [early, quiet(undefined)] }, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    await assert.rejects(choose(w, d), (error) => error instanceof BaseCheckError && /ran into the PULL's own bound of 150 minutes/.test(error.message));
    assert.equal(pullsOf(w).length, 2);
    assert.equal(pullsOf(w)[1].killedAt, 150 * MIN, 'the second attempt got what was left of the one bound');
    assert.ok(d.logged.some((l) => l.endsWith('trying once more (76.0 min of its 150-minute bound are left)')));
  });

  it('the library has no default docker and no default clock: chooseBase without spawn or timers throws a plain error before any docker call, and the source imports no child_process', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const { spawn: omitted, ...withoutSpawn } = deps(w);
    assert.equal(typeof omitted, 'function');
    await assert.rejects(chooseBase(withoutSpawn), /^Error: chooseBase needs `spawn` and `timers`/);
    const { timers: omittedTimers, ...withoutTimers } = deps(w);
    assert.equal(typeof omittedTimers.now, 'function');
    await assert.rejects(chooseBase(withoutTimers), /chooseBase needs `spawn` and `timers`/);
    assert.equal(w.calls.length, 0, 'no docker call was made');
    assert.equal(w.spawns.length, 0);
    const source = readFileSync(path.join(import.meta.dirname, 'ci-images-base.mjs'), 'utf8');
    const imports = source.split('\n').filter((line) => line.startsWith('import '));
    assert.ok(!imports.some((line) => /node:child_process|node:timers|node:process/.test(line)), 'no real spawn, timer or process is imported by the library');
    assert.ok(!source.split('\n').some((line) => !/^\s*(\/\/|\/\*|\*)/.test(line) && line.includes('process.cwd')), 'no working directory is read by the library');
  });

  it('a pull that cannot be started rejects with the error of the system', async () => {
    const clock = fakeClock();
    const child = (command, args) => { throw Object.assign(new Error(`spawn ${command} ENOENT`), { args }); };
    await assert.rejects(clock.drive(streamPull({ ref: SERVER, spawn: child, timers: clock.timers, log: () => undefined, boundMs: PULL_BOUND_MS })), /spawn docker ENOENT/);
  });

  it('shows the free space the pull has taken in the 5-minute lines, from the drive already located (no docker call while it runs)', async () => {
    let free = 80e9;
    const w = world({ plans: { [SERVER]: [{ ...quiet(11 * MIN), done: () => w.images.add(SERVER) }] }, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w, { statfs: () => { free -= 1e9; return { bsize: 1, bavail: free }; } });
    await choose(w, d);
    const beat = d.logged.find((l) => l.includes('still running'));
    assert.match(beat, /\[\+5\.0 min\]: still running; nothing from docker for 5\.0 min; its last line was "a1b2c3: Pulling fs layer"; \d+\.\d GB free on the drive, \d+\.\d GB less than before the pull$/);
    assert.deepEqual(w.verbs().filter((v) => v === 'info --format'), ['info --format'], 'docker info was asked once, before the pull');
  });
});

describe('the disk reading does not depend on one docker info (R1162)', () => {
  it('asks docker info up to three times, each with a 120-second bound, and goes on with the first answer', () => {
    const asked = [];
    let attempt = 0;
    const run = (args, opts) => {
      asked.push([args[0], opts.timeoutMs]);
      attempt += 1;
      if (attempt < 3) throw Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' });
      return 'C:\\ProgramData\\docker\n';
    };
    const reading = freeSpace({ run, statfs: () => ({ bsize: 1, bavail: 70e9 }), workspace: WORKSPACE });
    assert.deepEqual(asked, [['info', 120_000], ['info', 120_000], ['info', 120_000]]);
    assert.equal(reading.whose, 'docker');
    assert.equal(reading.bytes, 70e9);
    assert.deepEqual(reading.failures, ['spawnSync docker ETIMEDOUT', 'spawnSync docker ETIMEDOUT']);
  });

  it('reads the drive of the workspace when docker info never answers, and says so: "the workspace\'s drive, which may not be Docker\'s"; under the needed figure it stops as before', async () => {
    const timeout = () => { throw Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }); };
    const asked = [];
    const w = world({ free: 80e9, info: timeout, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w, { statfs: (dir) => { asked.push(dir); return { bsize: 1, bavail: w.state.free }; } });
    assert.equal((await choose(w, d)).ref, SERVER);
    assert.equal(w.calls.filter((c) => c.args[0] === 'info').length, 3, 'three tries, once per check (the answer is remembered)');
    assert.deepEqual([...new Set(asked)], ['C:\\']);
    assert.ok(d.logged.includes('base check: docker info did not answer in 3 tries (spawnSync docker ETIMEDOUT); the drive of the workspace is read instead'));
    assert.ok(d.logged.some((l) => l.startsWith('base check: free space on the workspace\'s drive (C:\\), which may not be Docker\'s, before pulling mcr.microsoft.com/windows/server:ltsc2025') && l.includes('80.0 GB')));

    const low = world({ free: 12e9, info: timeout, lists: { [SERVER]: listing({ system: full }) } });
    await assert.rejects(choose(low, deps(low)), (error) => error instanceof DiskError && /^only 12\.0 GB is free on the workspace's drive \(C:\\\), which may not be Docker's, and pulling /.test(error.message));
    assert.equal(pullsOf(low).length, 0);
  });

  it('with no docker info and no workspace the disk cannot be read: said, and the pull goes ahead (as before)', async () => {
    const w = world({ info: () => { throw new Error('docker info exited 1'); }, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w, { workspace: '' });
    assert.equal((await choose(w, d)).ref, SERVER);
    assert.ok(d.logged.some((l) => /^base check: free space could not be read \(docker info did not answer in 3 tries \(docker info exited 1\) and the workspace is not known\); pulling .* goes ahead without the disk check$/.test(l)));
  });

  it('shows docker system df and docker image ls before the first pull, each bounded; a failure of either is said and tolerated', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const asked = [];
    const run = (args, opts) => {
      if (args[0] === 'system' || (args[0] === 'image' && args[1] === 'ls')) asked.push([args.join(' '), opts.timeoutMs]);
      if (args[0] === 'image' && args[1] === 'ls') throw new Error('docker image exited 1: boom');
      return w.run(args, opts);
    };
    const d = deps(w, { run });
    await choose(w, d);
    const df = d.logged.findIndex((l) => l.startsWith('base check: docker system df:\n  TYPE'));
    const ls = d.logged.findIndex((l) => l === 'base check: docker image ls could not be read (boom); going on');
    const space = d.logged.findIndex((l) => l.startsWith('base check: free space on the drive of'));
    const pulled = d.logged.findIndex((l) => l.includes('docker pull ['));
    assert.ok(df >= 0 && ls > df && space > ls && pulled > space, `${df} ${ls} ${space} ${pulled}`);
    assert.deepEqual(asked, [['system df', 120_000], ['image ls', 120_000]]);
  });
});

describe('the Windows base stage\'s bound is computed in one place and the texts quote it (R1160)', () => {
  const ROOT = path.join(import.meta.dirname, '..');
  const text = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

  it('counts every step at its bound: 69 minutes once, 14 per candidate that is pulled, one candidate 233, both 397, and a stage bound of 420 with a margin of 23', () => {
    assert.deepEqual(worstCaseMinutes(), { once: 69, perCandidate: 14, pull: 150, one: 233, both: 397 });
    assert.equal(STAGE_BOUND_MINUTES, 420);
    assert.equal(STAGE_BOUND_MINUTES - worstCaseMinutes().both, WORST_CASE_MARGIN);
    assert.equal(PULL_RETRY_MIN_MS, PULL_BOUND_MS / 2, 'a retry needs half the bound');
    // the steps that were left out of the first count (the review's M1): isLocal, the removals of the check container around the listing, the three docker info tries
    assert.equal(STEP_MINUTES.isLocal, 1);
    assert.equal(STEP_MINUTES.removeContainer, 3);
    assert.equal(STEP_MINUTES.locate, 6, 'three tries of 120 seconds');
    assert.equal(worstCaseMinutes({ ...STEP_MINUTES, install: 21 }).both, 398, 'the sum follows its steps');
  });

  it('the Jenkinsfile\'s bounds are the computed ones (the wait for the agent, the base stage; the node block adds the node wait, the checkout, the image stage and a slack), and the Jenkinsfile, the docs and the register quote the same three figures', () => {
    const jenkins = text('Jenkinsfile');
    const given = /onAgentSoon\('windows-x64', (\d+), (\d+)\)/.exec(jenkins);
    // D100: the base and the image are ONE node block on the agent. Its bound is the wait for the node (10) and the checkout (5), the base stage's computed bound (420), the image stage's 150 and
    // 15 of slack (the stamps and the finally): 600, so an inner timeout, never the block's own, ends a slow stage. Each stage keeps its own timeout inside the block.
    const IMAGE_STAGE_MINUTES = 150;
    const BLOCK_SLACK_MINUTES = 15;
    const blockBound = STEP_MINUTES.acquire + STEP_MINUTES.checkout + STAGE_BOUND_MINUTES + IMAGE_STAGE_MINUTES + BLOCK_SLACK_MINUTES;
    assert.equal(blockBound, 600);
    assert.deepEqual([Number(given?.[1]), Number(given?.[2])], [STEP_MINUTES.acquire, blockBound]);
    assert.ok(jenkins.includes(`timeout(time: ${IMAGE_STAGE_MINUTES}, unit: 'MINUTES')`), 'the image stage\'s own timeout');
    assert.ok(jenkins.includes(`timeout(time: ${STAGE_BOUND_MINUTES}, unit: 'MINUTES')`), 'the base stage\'s own timeout is the computed bound');
    const { one, both } = worstCaseMinutes();
    const register = text('docs/superpowers/plans/rulings-register.md');
    const r1160 = register.slice(register.indexOf('### R1160'), register.indexOf('### R1161'));
    for (const [name, body] of [['Jenkinsfile', jenkins], ['docs/deploy.md', text('docs/deploy.md')], ['R1160', r1160]]) {
      for (const figure of [one, both, STAGE_BOUND_MINUTES]) assert.match(body, new RegExp(`(?<![\\d.])${figure} minutes`), `${name} says ${figure} minutes`);
    }
  });
});

describe('what the failure says when no candidate is chosen', () => {
  it('every candidate listed and lacking a DLL: the "none has every DLL" headline, with each base\'s missing names, and the removed bases', async () => {
    const w = world({ lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: ['kernel32.dll'] }) } });
    await assert.rejects(choose(w, deps(w)), (error) => {
      assert.match(error.message, /^none of the candidate bases has every system DLL the shipped programs need/);
      assert.match(error.message, /- mcr\.microsoft\.com\/windows\/server:ltsc2025: is missing 1 DLL\(s\) the shipped programs need: glu32\.dll/);
      assert.match(error.message, /- mcr\.microsoft\.com\/windows:ltsc2019: is missing 2 DLL\(s\)/);
      return true;
    });
    assert.deepEqual([...w.images], [], 'listed bases that lack a DLL and were pulled by this build are removed');
  });

  it('every candidate refused by the engine: says so, says it is about the engine or its resources and not about DLLs, gives each daemon sentence, keeps both bases (never the DLL headline)', async () => {
    const w = world({ startFails: { [SERVER]: 'oom', [CLIENT]: 'refusal' } });
    await assert.rejects(choose(w, deps(w)), (error) => {
      assert.match(error.message, /^the engine refused to create or start a container from EVERY candidate base, so no base could be listed and nothing is known about their DLLs: this is about the agent's engine, its host or its resources/);
      assert.ok(!error.message.includes('none of the candidate bases has every system DLL'));
      assert.match(error.message, /- mcr\.microsoft\.com\/windows\/server:ltsc2025: was refused by the engine on this host: docker: Error response from daemon: hcs::CreateComputeSystem x: not enough memory resources/);
      assert.match(error.message, /- mcr\.microsoft\.com\/windows:ltsc2019: was refused by the engine on this host: docker: Error response from daemon: container x encountered an error during CreateContainer/);
      assert.match(error.message, /not tested +not tested/);
      return true;
    });
    assert.deepEqual([...w.images].sort(), [SERVER, CLIENT], 'both refused bases were kept (the worst case on the disk: two bases)');
    assert.ok(!w.calls.some((c) => c.args[0] === 'image' && c.args[1] === 'rm'));
  });

  it('a mix (one listed and lacking a DLL, one refused): says both, removes only the listed one', async () => {
    const w = world({ startFails: { [CLIENT]: 'oom' }, lists: { [SERVER]: listing({ system: gdiOnly }) } });
    await assert.rejects(choose(w, deps(w)), (error) => {
      assert.match(error.message, /^no candidate base is usable: some were listed and lack DLLs the shipped programs need, and some were refused by the engine/);
      assert.ok(!error.message.startsWith('none of the candidate bases'));
      assert.match(error.message, /server:ltsc2025: is missing 1 DLL/);
      assert.match(error.message, /windows:ltsc2019: was refused by the engine/);
      return true;
    });
    assert.deepEqual([...w.images], [CLIENT], 'the refused base stays, the listed one that lacked a DLL is gone');
  });

  it('a base that was on the agent before is kept whatever happens, and a refused one says its size is unknown when the engine does not say', async () => {
    const w = world({ present: [SERVER], startFails: { [SERVER]: 'refusal' }, lists: { [CLIENT]: listing({ system: full }) } });
    const d = deps(w, { run: (args, opts) => (args.includes('{{.Size}}') ? (() => { throw new Error('inspect failed'); })() : w.run(args, opts)) });
    assert.equal((await choose(w, d)).ref, CLIENT);
    assert.ok(d.logged.some((l) => l.startsWith(`base check: ${SERVER} is KEPT on the agent (its size is not known)`)));
    assert.ok(w.images.has(SERVER));
  });
});

describe('the table', () => {
  it('has a row per needed DLL (with who needs it), per wanted DLL and the .NET Framework, and a column per candidate', () => {
    const table = renderTable(
      [
        { ref: SERVER, listed: true, missingNeeded: ['glu32.dll'], missingWanted: [], dotnet: true },
        { ref: CLIENT, listed: false, reason: 'x' },
      ],
      { needed, wanted },
    );
    const lines = table.split('\n');
    assert.equal(lines[0], 'base candidates:');
    assert.match(lines[1], /^ +DLL +windows\/server:ltsc2025 +windows:ltsc2019$/);
    assert.match(table, /gdi32\.dll {2}\(needed: ffmpeg\.exe, cpfind\.exe, enfuse\.exe and 1 more\) +present +not tested/);
    assert.match(table, /glu32\.dll {2}\(needed: cpfind\.exe\) +MISSING +not tested/);
    assert.match(table, /late\.dll {2}\(wanted, delay-load: ffmpeg\.exe\) +present +not tested/);
    assert.equal(lines.length, 2 + 3 + 1 + 1);
  });
});

describe('what the programs need, from the fetched tools folder', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'aim-base-'));
  after(() => rmSync(temp, { recursive: true, force: true }));
  const put = (relative, bytes) => {
    mkdirSync(path.dirname(path.join(temp, relative)), { recursive: true });
    writeFileSync(path.join(temp, relative), bytes);
  };
  const manifest = {
    platforms: {
      'win32-x64': {
        tools: {
          ffmpeg: { ships: true, provides: ['ffmpeg', 'ffprobe'] },
          hugin: { ships: true, provides: ['cpfind'] },
          ascmhl: { ships: false, provides: ['ascmhl'] },
        },
      },
    },
  };

  it('finds each program a shipped tool provides under the tool\'s folder (a bin folder too), skips a tool that is not shipped, and names a program that is missing', () => {
    put('ffmpeg/bin/ffmpeg.exe', fakePe({ imports: ['gdi32.dll', 'vcruntime140.dll'] }));
    put('ffmpeg/bin/ffprobe.exe', fakePe({ imports: ['gdi32.dll'] }));
    put('hugin/bin/cpfind.exe', fakePe({ imports: ['huginbase.dll', 'kernel32.dll'], delay: ['late.dll'] }));
    put('hugin/bin/huginbase.dll', fakePe({ imports: ['opengl32.dll', 'msvcp140.dll'] }));
    const found = shippedPrograms({ manifest, toolsDir: temp });
    assert.deepEqual(found.programs.map((p) => path.relative(temp, p).split(path.sep).join('/')), ['ffmpeg/bin/ffmpeg.exe', 'ffmpeg/bin/ffprobe.exe', 'hugin/bin/cpfind.exe']);
    assert.deepEqual(found.missing, []);
    const missing = shippedPrograms({ manifest: { platforms: { 'win32-x64': { tools: { rclone: { ships: true, provides: ['rclone'] } } } } }, toolsDir: temp });
    assert.match(missing.missing[0], /^rclone \(in .*rclone\)$/);
  });

  it('the stage\'s needs leave out the Visual C++ runtime DLLs the Dockerfile installs, and a missing program fails with the list', () => {
    const needs = shippedNeeds({ manifest, toolsDir: temp, installedByDockerfile: bases.installedByDockerfile });
    assert.deepEqual([...needs.needed.keys()].sort(), ['gdi32.dll', 'kernel32.dll', 'opengl32.dll']);
    assert.deepEqual(needs.installed, ['vcruntime140.dll', 'msvcp140.dll']);
    assert.deepEqual(needs.problems, []);
    assert.deepEqual([...needs.wanted.keys()], ['late.dll']);
    assert.equal(needs.programs.length, 3);
    assert.throws(() => shippedNeeds({ manifest: { platforms: { 'win32-x64': { tools: { rclone: { ships: true, provides: ['rclone'] } } } } }, toolsDir: temp }), /not in the fetched tools folder/);
  });
});

describe('a file the host cannot read or parse', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'aim-base-bad-'));
  after(() => rmSync(temp, { recursive: true, force: true }));
  const manifest = { platforms: { 'win32-x64': { tools: { ffmpeg: { ships: true, provides: ['ffmpeg', 'ffprobe'] } } } } };

  it('is one logged problem and the other programs are still read: a header cut at the offset that used to throw, and a DLL that cannot be read', () => {
    mkdirSync(path.join(temp, 'ffmpeg'), { recursive: true });
    const whole = fakePe({ imports: ['gdi32.dll'] });
    const pe = whole.readUInt32LE(60);
    writeFileSync(path.join(temp, 'ffmpeg', 'ffmpeg.exe'), whole.subarray(0, pe + 24));
    writeFileSync(path.join(temp, 'ffmpeg', 'ffprobe.exe'), fakePe({ imports: ['user32.dll', 'broken.dll'] }));
    writeFileSync(path.join(temp, 'ffmpeg', 'broken.dll'), whole.subarray(0, pe + 25));
    const needs = shippedNeeds({ manifest, toolsDir: temp, installedByDockerfile: bases.installedByDockerfile });
    assert.deepEqual([...needs.needed.keys()], ['user32.dll']);
    assert.deepEqual(needs.problems, []);
    const unreadable = neededDlls({ programs: [path.join(temp, 'ffmpeg', 'ffprobe.exe'), path.join(temp, 'ffmpeg', 'ffmpeg.exe')], read: (file) => { if (file.endsWith('broken.dll')) throw new Error('EBUSY: resource busy or locked\nmore'); return readFileSync(file); } });
    assert.deepEqual(unreadable.problems.map((p) => p.replace(temp, '')), [`${path.sep}ffmpeg${path.sep}broken.dll: EBUSY: resource busy or locked (its imports are not counted)`]);
    assert.deepEqual([...unreadable.needed.keys()], ['user32.dll']);
  });
});

describe('the choice is handed to the build', () => {
  it('reads the base from the file the choice was written to, and says to run `base win` first when there is none or it is not a base', () => {
    assert.equal(readChosenBase(() => JSON.stringify({ ref: CLIENT })), CLIENT);
    assert.throws(() => readChosenBase(() => { throw new Error('ENOENT'); }), /run 'node scripts\/ci-images\.mjs base win' before 'build win'/);
    assert.throws(() => readChosenBase(() => JSON.stringify({ ref: 'docker.io/x:1' })), /does not name a base image/);
  });
});
