// Tests for scripts/ci-images-base.mjs, the Windows stage's choice of its base image by what the shipped programs import: the candidate order, the disk
// check before a pull, the listing container, the first candidate that has every needed DLL winning, a rejected candidate removed only when this build pulled
// it, and the table. Docker, the disk and the container are fakes; nothing here needs Windows. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  BaseCheckError,
  DiskError,
  assess,
  chooseBase,
  listingArgs,
  loadBases,
  parseListing,
  readChosenBase,
  renderTable,
  shippedNeeds,
  shippedPrograms,
} from './ci-images-base.mjs';
import { fakePe } from './pe-fixture.mjs';
import { neededDlls } from './pe-imports.mjs';

const SERVER = 'mcr.microsoft.com/windows/server:ltsc2025';
const CLIENT = 'mcr.microsoft.com/windows:ltsc2019';
const NAME = 'aim-ci-win-abcdef12';
const RUN_FLAGS = ['--isolation=hyperv', '--memory=2g'];
const bases = loadBases();
const needed = new Map([['gdi32.dll', ['ffmpeg.exe', 'cpfind.exe', 'enfuse.exe', 'pto_gen.exe']], ['glu32.dll', ['cpfind.exe']], ['kernel32.dll', ['enfuse.exe']]]);
const wanted = new Map([['late.dll', ['ffmpeg.exe']]]);

/** What `cmd /c dir /b ...` prints in the container: System32's names, the separator, the .NET Framework 4 folder's names, END. */
const listing = ({ system = [], dotnet = true } = {}) =>
  [...system, 'mscoree.dll', '----', ...(dotnet ? ['clr.dll', 'mscorlib.dll'] : []), 'END'].join('\r\n');

/**
 * A docker with an engine's memory: images that are on the agent, what a pull adds, what each base lists in its container, the free space (a pull takes
 * `size` of it) and every call, in order. `pullFails` maps a base to how many pulls of it fail; `startFails` maps a base to how its container fails: 'refusal'
 * (the daemon refuses, as for the client-host refusal), 'timeout' or 'crash' (a failure that has no daemon sentence in it).
 * Errors are shaped like the real runner's: a call made WITHOUT `both: true` can only say "Command failed: docker ..." (docker's stderr goes to the build log, not
 * to the error), a call with it says "docker <verb> exited N: <the daemon's first line>" (scripts/ci-images.mjs runTool); a timeout is spawnSync's own.
 */
/** The error a failed pull or container makes: the real runner's shape (see above). */
const EXIT = { run: 125, pull: 1 };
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

function world({ present = [], lists = {}, free = 100e9, pullFails = {}, startFails = {}, size = 15e9 } = {}) {
  const images = new Set(present);
  const calls = [];
  const state = { free };
  const pull = (ref, opts) => {
    if ((pullFails[ref] ?? 0) > 0) {
      pullFails[ref] -= 1;
      throw failure('pull', `Error response from daemon: pull access denied for ${ref}`, opts, ref);
    }
    images.add(ref);
    state.free -= size;
    return '';
  };
  const run = (args, opts = {}) => {
    calls.push({ args, opts });
    const [verb, sub] = args;
    if (verb === 'info') return 'C:\\ProgramData\\docker\n';
    if (verb === 'pull') return pull(args[1], opts);
    if (verb === 'run') return listingOf(args[args.indexOf('cmd') - 1], startFails[args[args.indexOf('cmd') - 1]], lists, opts);
    if (verb === 'image' && sub === 'inspect' && !images.has(args.at(-1))) throw new Error('No such image');
    if (verb === 'image' && sub === 'rm') images.delete(args[2]);
    if (verb === 'image' && args.includes('{{.Size}}')) return '6700000000\n';
    if (verb === 'image') return 'sha256:x';
    throw new Error(`unexpected docker call: ${args.join(' ')}`);
  };
  return { run, calls, images, state, verbs: () => calls.map((c) => c.args.slice(0, 2).join(' ')) };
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
    logged,
    removed,
    ...over,
  };
}

const full = ['gdi32.dll', 'glu32.dll', 'kernel32.dll', 'late.dll'];
const gdiOnly = ['gdi32.dll', 'kernel32.dll'];

describe('the candidate list', () => {
  it('is one file, first the Windows Server base, then the Windows image, each with sizes and a disk threshold', () => {
    assert.deepEqual(bases.candidates.map((c) => c.ref), [SERVER, CLIENT]);
    for (const c of bases.candidates) {
      assert.ok(c.minFreeGB > c.compressedGB * 2, `${c.ref}: the threshold is more than twice the compressed size`);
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
  it('tries the candidates in order and takes the first with every needed DLL: the first one when it has them, and the second is never touched', () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    const chosen = chooseBase(d);
    assert.equal(chosen.ref, SERVER);
    assert.deepEqual(w.verbs(), ['image inspect', 'info --format', 'pull mcr.microsoft.com/windows/server:ltsc2025', 'info --format', 'run --rm']);
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)));
    assert.ok(w.images.has(SERVER), 'the chosen base stays on the agent');
    assert.ok(d.logged.some((l) => l === `base check: ${SERVER} has every DLL the shipped programs need`));
  });

  it('a candidate missing a needed DLL is rejected in words with its names, removed because this build pulled it, and the next one is tried', () => {
    const w = world({ lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    const chosen = chooseBase(d);
    assert.equal(chosen.ref, CLIENT);
    assert.ok(d.logged.includes(`base check: ${SERVER} is missing 1 DLL(s) the shipped programs need: glu32.dll`));
    assert.ok(w.calls.some((c) => c.args.join(' ') === `image rm ${SERVER}`), 'the rejected base is removed by name');
    assert.ok(!w.calls.some((c) => c.args.join(' ') === `image rm ${CLIENT}`));
    assert.deepEqual(chosen.results.map((r) => [r.ref, r.ok, r.pulledByUs]), [[SERVER, false, true], [CLIENT, true, true]]);
    const table = d.logged.filter((l) => l.startsWith('base candidates:')).at(-1);
    assert.match(table, /glu32\.dll .*MISSING +present/);
    assert.match(table, /gdi32\.dll .*present +present/);
  });

  it('a rejected candidate that was on the agent before this build is NOT removed', () => {
    const w = world({ present: [SERVER], lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    assert.equal(chooseBase(d).ref, CLIENT);
    assert.ok(!w.calls.some((c) => c.args.join(' ') === `image rm ${SERVER}`));
    assert.ok(!w.calls.some((c) => c.args[0] === 'pull' && c.args[1] === SERVER), 'and it is not pulled again');
    assert.ok(w.images.has(SERVER));
    assert.ok(d.logged.some((l) => l.includes('already on the agent, not pulled')));
  });

  it('no candidate satisfies: it throws with the whole table (every needed DLL, each candidate, present or MISSING) and has removed what it pulled', () => {
    const w = world({ lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: ['kernel32.dll'] }) } });
    assert.throws(
      () => chooseBase(deps(w)),
      (error) => {
        assert.match(error.message, /none of the candidate bases has every system DLL the shipped programs need/);
        assert.match(error.message, /windows\/server:ltsc2025 +windows:ltsc2019/);
        assert.match(error.message, /gdi32\.dll .*present +MISSING/);
        assert.match(error.message, /glu32\.dll .*MISSING +MISSING/);
        assert.match(error.message, /late\.dll .*wanted, delay-load.*MISSING +MISSING/);
        assert.match(error.message, /\.NET Framework 4 CLR .*present +present/);
        return true;
      },
    );
    assert.deepEqual([...w.images], [], 'both rejected bases were pulled by this build and are gone');
  });

  it('a pull that fails once is tried once more; the second attempt\'s success goes on as if nothing happened', () => {
    const w = world({ pullFails: { [SERVER]: 1 }, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    assert.equal(chooseBase(d).ref, SERVER);
    assert.equal(w.calls.filter((c) => c.args[0] === 'pull').length, 2);
    assert.ok(d.logged.some((l) => /^base check: pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 failed \(Error response from daemon: pull access denied.*\); trying once more$/.test(l)));
  });

  it('a pull that fails twice ends the STAGE with the daemon\'s words, keeps what was pulled and never moves on to the next base (the network must not decide the base)', () => {
    const w = world({ pullFails: { [SERVER]: 2 }, lists: { [CLIENT]: listing({ system: full }) } });
    assert.throws(() => chooseBase(deps(w)), (error) => {
      assert.ok(error instanceof BaseCheckError);
      assert.match(error.message, /^pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 failed twice, so the stage stops \(a failed pull says nothing about the base, and what was pulled is kept\): Error response from daemon: pull access denied for /);
      assert.ok(!error.message.includes('Command failed'), 'the reason is the daemon\'s sentence, not the command line');
      return true;
    });
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)), 'the second base is never touched');
    assert.ok(!w.calls.some((c) => c.args[0] === 'image' && c.args[1] === 'rm'), 'nothing is removed');
  });

  it('a container the daemon refuses to create or start from a base on this host moves the check on, with the daemon\'s sentence (not "Command failed: docker run ..."); the base is KEPT, with its size, and the next base is tried', () => {
    const w = world({ startFails: { [SERVER]: 'refusal' }, lists: { [CLIENT]: listing({ system: full }) } });
    const d = deps(w);
    const chosen = chooseBase(d);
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

  it('a listing container that times out or fails without a daemon sentence says nothing about the base: the stage stops and keeps the image', () => {
    for (const how of ['timeout', 'crash']) {
      const w = world({ startFails: { [SERVER]: how }, lists: { [CLIENT]: listing({ system: full }) } });
      const d = deps(w);
      assert.throws(() => chooseBase(d), (error) => error instanceof BaseCheckError && /failed in a way that says nothing about the base, so the stage stops/.test(error.message), how);
      assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)), how);
      assert.ok(!w.calls.some((c) => c.args[0] === 'image' && c.args[1] === 'rm'), how);
      assert.deepEqual(d.removed, [NAME, NAME], 'the container is removed by name before the listing and after it');
    }
  });

  it('a listing that was cut short stops the stage (it is not read as "everything is missing" and says nothing about the base)', () => {
    const w = world({ lists: { [SERVER]: 'gdi32.dll\r\n----\r\nclr.dll', [CLIENT]: listing({ system: full }) } });
    assert.throws(() => chooseBase(deps(w)), (error) => error instanceof BaseCheckError && /could not be read \(the container's listing is cut short.*says nothing about the base/.test(error.message));
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)));
  });

  it('refuses before the pull when the drive of Docker\'s data root has less than the threshold, saying the numbers, and pulls nothing', () => {
    const w = world({ free: 12e9, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    assert.throws(() => chooseBase(d), (error) => {
      assert.ok(error instanceof DiskError);
      assert.match(error.message, /only 12\.0 GB is free on the drive of C:\\ProgramData\\docker, and pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 \(6\.7 GB compressed\) needs at least 25 GB/);
      assert.match(error.message, /an estimate/);
      return true;
    });
    assert.ok(!w.calls.some((c) => c.args[0] === 'pull'));
    assert.ok(d.logged.some((l) => l.startsWith('base check: free space on the drive of C:\\ProgramData\\docker') && l.includes('12.0 GB')));
  });

  it('a disk that is too full stops the stage even after a rejected candidate (the next pull is not tried)', () => {
    const w = world({ free: 30e9, size: 15e9, lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: full }) } });
    assert.throws(() => chooseBase(deps(w)), DiskError);
    assert.equal(w.calls.filter((c) => c.args[0] === 'pull').length, 1);
  });

  it('prints the free space before and after each pull, so the first run gives real numbers', () => {
    const w = world({ free: 80e9, size: 14e9, lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    chooseBase(d);
    assert.ok(d.logged.some((l) => /free space on the drive of C:\\ProgramData\\docker before pulling .*: 80\.0 GB/.test(l)));
    assert.ok(d.logged.includes('base check: free space after the pull: 66.0 GB (the pull took 14.0 GB of the drive)'));
  });

  it('asks for the free space of the DRIVE ROOT, not of the data root (which an agent that is not an administrator cannot open), and a statfs that fails is said and the stage goes on', () => {
    const asked = [];
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w, { statfs: (dir) => { asked.push(dir); return { bsize: 1, bavail: 80e9 }; } });
    chooseBase(d);
    assert.deepEqual([...new Set(asked)], ['C:\\']);

    const blind = world({ lists: { [SERVER]: listing({ system: full }) } });
    const e = deps(blind, { statfs: () => { throw Object.assign(new Error('EPERM: operation not permitted, statfs \'C:\\ProgramData\\docker\''), { code: 'EPERM' }); } });
    assert.equal(chooseBase(e).ref, SERVER, 'the base is pulled and chosen: an unreadable disk is no verdict on a base');
    assert.ok(e.logged.some((l) => /^base check: free space could not be read \(EPERM: operation not permitted.*\); pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 \(6\.7 GB compressed\) goes ahead without the disk check$/.test(l)));
    assert.ok(!e.logged.some((l) => l.includes('free space after the pull')));

    const noInfo = world({ lists: { [SERVER]: listing({ system: full }) } });
    const g = deps(noInfo, { run: (args, opts) => { if (args[0] === 'info') throw new Error('docker info exited 1'); return noInfo.run(args, opts); } });
    assert.equal(chooseBase(g).ref, SERVER);
    assert.ok(g.logged.some((l) => l.startsWith('base check: free space could not be read (docker info exited 1)')));
  });

  it('a base already on the agent needs only the build\'s space; under it the stage stops, over it nothing is pulled', () => {
    const lists = { [SERVER]: listing({ system: full }) };
    const low = world({ present: [SERVER], free: 3e9, lists });
    assert.throws(() => chooseBase(deps(low)), /needs at least 5 GB/);
    const enough = world({ present: [SERVER], free: 9e9, lists });
    assert.equal(chooseBase(deps(enough)).ref, SERVER);
    assert.ok(!enough.calls.some((c) => c.args[0] === 'pull'));
  });

  it('the container is removed by name after the listing, as the sweep would (its name is in the check container family)', () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const d = deps(w);
    chooseBase(d);
    assert.deepEqual(d.removed, [NAME, NAME]);
    const run = w.calls.find((c) => c.args[0] === 'run');
    assert.equal(run.args[run.args.indexOf('--name') + 1], NAME);
    assert.ok(run.opts.timeoutMs > 0, 'bounded by a timeout');
  });

  it('a leftover container of the same name is removed BEFORE the listing container is started (so a name conflict cannot refuse a base), and again after it', () => {
    const w = world({ lists: { [SERVER]: listing({ system: full }) } });
    const events = [];
    const d = deps(w, { removeContainer: ({ name }) => events.push(`rm ${name}`), run: (args, opts) => { if (args[0] === 'run') events.push('run'); return w.run(args, opts); } });
    chooseBase(d);
    assert.deepEqual(events, [`rm ${NAME}`, 'run', `rm ${NAME}`]);
  });

  it('a pull that ends by its time bound is the same as a pull that fails: once more, then the stage stops with that error and keeps the image, and no further base is tried', () => {
    const w = world({ lists: { [CLIENT]: listing({ system: full }) } });
    const timeout = () => Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const run = (args, opts) => {
      if (args[0] === 'pull') {
        w.calls.push({ args, opts });
        throw timeout();
      }
      return w.run(args, opts);
    };
    assert.throws(() => chooseBase(deps(w, { run })), (error) => error instanceof BaseCheckError && /^pulling mcr\.microsoft\.com\/windows\/server:ltsc2025 failed twice, so the stage stops .*: spawnSync docker ETIMEDOUT$/.test(error.message));
    const pulls = w.calls.filter((c) => c.args[0] === 'pull');
    assert.equal(pulls.length, 2);
    assert.ok(pulls.every((c) => c.opts.timeoutMs === 45 * 60_000 && c.opts.both === true), 'each attempt is bounded at 45 minutes');
    assert.ok(!w.calls.some((c) => c.args.includes(CLIENT)));
  });

  it('says without failing when a base has no .NET Framework 4 CLR: aim-helper.exe is wanted, not needed', () => {
    const w = world({ lists: { [SERVER]: listing({ system: full, dotnet: false }) } });
    const d = deps(w);
    assert.equal(chooseBase(d).ref, SERVER);
    assert.ok(d.logged.some((l) => /has no \.NET Framework 4 CLR: aim-helper\.exe cannot run there, and AIM goes on without it with one alert/.test(l)));
    assert.match(d.logged.at(-1), /\.NET Framework 4 CLR .*MISSING/);
  });
});

describe('what the failure says when no candidate is chosen', () => {
  it('every candidate listed and lacking a DLL: the "none has every DLL" headline, with each base\'s missing names, and the removed bases', () => {
    const w = world({ lists: { [SERVER]: listing({ system: gdiOnly }), [CLIENT]: listing({ system: ['kernel32.dll'] }) } });
    assert.throws(() => chooseBase(deps(w)), (error) => {
      assert.match(error.message, /^none of the candidate bases has every system DLL the shipped programs need/);
      assert.match(error.message, /- mcr\.microsoft\.com\/windows\/server:ltsc2025: is missing 1 DLL\(s\) the shipped programs need: glu32\.dll/);
      assert.match(error.message, /- mcr\.microsoft\.com\/windows:ltsc2019: is missing 2 DLL\(s\)/);
      return true;
    });
    assert.deepEqual([...w.images], [], 'listed bases that lack a DLL and were pulled by this build are removed');
  });

  it('every candidate refused by the engine: says so, says it is about the engine or its resources and not about DLLs, gives each daemon sentence, keeps both bases (never the DLL headline)', () => {
    const w = world({ startFails: { [SERVER]: 'oom', [CLIENT]: 'refusal' } });
    assert.throws(() => chooseBase(deps(w)), (error) => {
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

  it('a mix (one listed and lacking a DLL, one refused): says both, removes only the listed one', () => {
    const w = world({ startFails: { [CLIENT]: 'oom' }, lists: { [SERVER]: listing({ system: gdiOnly }) } });
    assert.throws(() => chooseBase(deps(w)), (error) => {
      assert.match(error.message, /^no candidate base is usable: some were listed and lack DLLs the shipped programs need, and some were refused by the engine/);
      assert.ok(!error.message.startsWith('none of the candidate bases'));
      assert.match(error.message, /server:ltsc2025: is missing 1 DLL/);
      assert.match(error.message, /windows:ltsc2019: was refused by the engine/);
      return true;
    });
    assert.deepEqual([...w.images], [CLIENT], 'the refused base stays, the listed one that lacked a DLL is gone');
  });

  it('a base that was on the agent before is kept whatever happens, and a refused one says its size is unknown when the engine does not say', () => {
    const w = world({ present: [SERVER], startFails: { [SERVER]: 'refusal' }, lists: { [CLIENT]: listing({ system: full }) } });
    const d = deps(w, { run: (args, opts) => (args.includes('{{.Size}}') ? (() => { throw new Error('inspect failed'); })() : w.run(args, opts)) });
    assert.equal(chooseBase(d).ref, CLIENT);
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
