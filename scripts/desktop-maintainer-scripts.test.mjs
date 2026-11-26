// Tests for the Debian package's two maintainer scripts (design 6.10, Task 231): apps/desktop/build/linux/aim-preinst.sh and aim-prerm.sh. dpkg runs them as root before it
// unpacks or removes the package, and each asks every running AIM of the package's own program to stop in order, as the user it runs as and in its own environment: `/opt/AIM/aim
// --quit`, the same second launch the Windows installer uses. What a user's process hands over (its environment, its command line) is data; root never interprets any of it.
//
// The files hold no test switch and read no environment variable. The test makes six lines of a COPY different (the files' own constants: the tools' search path, the process
// table's folder, the program's path, the launch's guard and its grace, and the name look-up's bound; it pins that each is one line of the shipped file) and runs the copy against a made process table, with stand-ins for
// `setpriv` (the tool that changes the user: it records its arguments and runs what follows `--`), `id` and the program. The text rules run on every machine; the runs need a real Linux
// (bash, /proc, `env`, `timeout`) and are listed in scripts/platform-skips.json. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = path.join(import.meta.dirname, '..');
const BUILD = path.join(ROOT, 'apps', 'desktop', 'build', 'linux');
const config = await import(pathToFileURL(path.join(ROOT, 'apps', 'desktop', 'electron-builder.config.mjs')).href);

const FILES = { preinst: 'aim-preinst.sh', prerm: 'aim-prerm.sh' };
/** The arguments dpkg passes that make each script ask (dpkg's maintainer-script protocol: preinst `install` and `upgrade`; prerm `remove`, `upgrade`, `failed-upgrade`, `deconfigure`). */
const ASKS = { preinst: ['install', 'upgrade'], prerm: ['remove', 'upgrade', 'failed-upgrade', 'deconfigure'] };
/** Arguments dpkg also passes, on which a script does nothing. */
const IDLE = { preinst: ['abort-upgrade'], prerm: ['abort-remove'] };

const source = (kind) => readFileSync(path.join(BUILD, FILES[kind]), 'utf8');
/** The fixed program text the launch runs as the user (the file's own `LAUNCHER='...'` line). */
const launcherOf = (kind) => /^LAUNCHER='([^'\n]*)'$/m.exec(source(kind))?.[1];
/** The text between the two marker lines: the asking logic. */
const SHARED_BEGIN = /^# ---- begin: the asking logic.*$/m;
const SHARED_END = /^# ---- end: the asking logic.*$/m;
function sharedBlock(text) {
  const begin = SHARED_BEGIN.exec(text);
  const end = SHARED_END.exec(text);
  assert.ok(begin !== null && end !== null && begin.index < end.index, 'the two marker lines of the asking logic');
  return text.slice(begin.index, end.index + end[0].length);
}
/** The shipped file's shell code: without its comment lines and without the perl text of LAUNCHER (the test pins that text whole, and it is not shell). */
const codeOf = (text) =>
  text
    .split('\n')
    .filter((line) => (!line.trimStart().startsWith('#') || line.startsWith('#!')) && !line.startsWith('LAUNCHER='))
    .join('\n');

describe('the two scripts, as text (every machine)', () => {
  it('are the files the packager\'s configuration hands to fpm, in the build resources folder, LF only, run by bash in its privileged mode', () => {
    assert.equal(config.BEFORE_INSTALL_SCRIPT, path.join(BUILD, FILES.preinst));
    assert.equal(config.BEFORE_REMOVE_SCRIPT, path.join(BUILD, FILES.prerm));
    for (const kind of Object.keys(FILES)) {
      const text = source(kind);
      assert.ok(existsSync(path.join(BUILD, FILES[kind])), kind);
      assert.equal(text.includes('\r'), false, `${kind}: LF line endings`);
      assert.ok(text.startsWith('#!/bin/bash -p\n'), `${kind}: bash -p reads neither $ENV nor $BASH_ENV, imports no function from the environment and ignores SHELLOPTS and BASHOPTS`);
    }
  });

  it('share one asking logic, between two marker lines: the copies are equal', () => {
    assert.equal(sharedBlock(source('preinst')), sharedBlock(source('prerm')));
  });

  it('keep the constants, each on a line of its own that the test replaces in a copy: the search path, the process table, the program (the one the configuration installs) and the guard\'s bound', () => {
    for (const kind of Object.keys(FILES)) {
      const text = source(kind);
      for (const line of ['PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'PROC=/proc', `PROGRAM=${config.INSTALL_PROGRAM}`, 'GUARD=100', 'GRACE=5', 'NAME_GUARD=5']) {
        assert.equal(text.split('\n').filter((l) => l === line).length, 1, `${kind}: ${line}`);
      }
      assert.equal(text.split('\n').filter((l) => /^(PATH|PROC|PROGRAM|GUARD|GRACE|NAME_GUARD)=/.test(l)).length, 6, `${kind}: no other assignment of the six`);
    }
    assert.equal(config.INSTALL_PROGRAM, '/opt/AIM/aim');
  });

  it('bound the asking launch above the program\'s own wait for the running app (--quit gives up after QUIT_WAIT_MS)', () => {
    const wait = Number(/export const QUIT_WAIT_MS = ([\d_]+);/.exec(readFileSync(path.join(ROOT, 'apps', 'desktop', 'src', 'quit-request.ts'), 'utf8'))?.[1].replaceAll('_', ''));
    assert.equal(wait, 90_000);
    const guard = Number(/^GUARD=(\d+)$/m.exec(source('preinst'))?.[1]);
    assert.ok(guard * 1000 > wait, `${guard} s is above ${wait} ms`);
    assert.ok(guard * 1000 <= wait + 30_000, 'and not by much more than that');
  });

  it('read no environment variable: every name in capitals that the code expands is one of the file\'s own constants, and every lower-case one is declared in the script (nothing is taken from the caller\'s environment)', () => {
    for (const kind of Object.keys(FILES)) {
      const code = codeOf(source(kind));
      const expanded = new Set([...code.matchAll(/\$\{?[#!]?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
      const own = new Set(['PATH', 'PROC', 'PROGRAM', 'GUARD', 'GRACE', 'NAME_GUARD', 'LAUNCHER', 'LC_ALL', 'AIM_WORDS', 'IFS']);
      for (const name of expanded) {
        if (name === name.toUpperCase()) {
          assert.ok(own.has(name), `${kind}: $${name} is not one of the script's own`);
        } else {
          const declared = new RegExp(String.raw`(?:\blocal\b[^\n]*\b${name}\b|\bread\b[^\n]*\b${name}\b|\bfor ${name} in\b|\b${name}\+?=)`);
          assert.match(code, declared, `${kind}: $${name} is declared nowhere`);
        }
      }
      assert.match(code, /^PATH=\/usr\/sbin:\/usr\/bin:\/sbin:\/bin$/m, kind);
      assert.match(code, /^export PATH LC_ALL$/m, kind);
    }
  });

  it('send no signal, run no code it was handed and start nothing: no kill, pkill, eval, source, backticks, bash -c, sudo, su, service or systemctl; the program is run once, with --quit', () => {
    for (const kind of Object.keys(FILES)) {
      const code = codeOf(source(kind));
      assert.doesNotMatch(code, /(?:^|[\s;&|(])(?:kill|pkill|killall|eval|source|sudo|su|runuser|service|systemctl|xargs|nohup|exec(?!\s+\{fd\}>&-))\s/m, kind);
      assert.doesNotMatch(code, /`|\$\(\(|\bbash\s+-c\b|\bsh\s+-c\b|\s\.\s+["$/]/, kind);
      assert.equal(code.match(/"\$PROGRAM"/g)?.length, 3, `${kind}: the program is named for the two matches of its path and for the one launch`);
      assert.equal(code.match(/--quit/g)?.length, undefined, `${kind}: no argument of any command is --quit`);
      assert.equal(launcherOf(kind).match(/--quit/g)?.length, 1, `${kind}: the one launch is --quit, written once, in the fixed program text`);
    }
  });

  it('keep the user\'s environment out of every argument list: the entries are written to a pipe by a builtin, and the program that runs as the user is a fixed text of perl (an essential package: no shell is started on the entries), read by the test whole', () => {
    const expected = String.raw`local $/; my $raw = <STDIN>; $raw = "" unless defined $raw; %ENV = (); for my $entry (split /\0/, $raw) { $entry =~ /\A([A-Za-z_][A-Za-z0-9_]*)=(.*)\z/s or next; $ENV{$1} = $2; } open(STDIN, "<", "/dev/null") or exit 126; exec { $ARGV[0] } $ARGV[0], "--quit"; exit 127;`;
    for (const kind of Object.keys(FILES)) {
      const code = codeOf(source(kind));
      assert.equal(launcherOf(kind), expected, kind);
      const uses = code.split('\n').filter((line) => /entries\[@\]/.test(line));
      assert.equal(uses.length, 1, `${kind}: the entries are expanded in one place`);
      assert.match(uses[0], /^\s*printf '%s\\0' "\$\{entries\[@\]\}" 2>\/dev\/null \| \($/, `${kind}: by the builtin printf, into the pipe`);
      const launch = code.split('\n').filter((line) => /\bsetpriv\b/.test(line));
      assert.equal(launch.length, 1, kind);
      assert.doesNotMatch(launch[0], /entries/, `${kind}: no entry in the launch's argument list`);
      assert.doesNotMatch(code, /\benv -i -- /, `${kind}: no entry after env`);
    }
  });

  it('change the user with setpriv (numeric ids, the process\'s own groups, no shell, no PAM; the account\'s name is looked up only to name it in a sentence), then run perl with an empty environment: the program text and the program\'s path are the only arguments after the `--`', () => {
    for (const kind of Object.keys(FILES)) {
      const code = codeOf(source(kind));
      const lines = code.split('\n').filter((line) => /\bsetpriv\b/.test(line));
      assert.equal(lines.length, 1, kind);
      assert.match(lines[0], /^\s*setsid --wait timeout --kill-after="\$GRACE" "\$GUARD" setpriv --reuid="\$euid" --regid="\$egid" "\$\{groupoption\[@\]\}" -- \/usr\/bin\/env -i \/usr\/bin\/perl -e "\$LAUNCHER" "\$PROGRAM" >\/dev\/null 2>&1$/);
    }
  });

  it('ask on the arguments dpkg gives that mean the package is about to change (and on no other), the pre-install script on install and upgrade, the pre-removal one on remove, upgrade, failed-upgrade and deconfigure', () => {
    assert.match(codeOf(source('preinst')), /^case "\$\{1-\}" in\n\s+install \| upgrade\) aim_ask_running \|\| exit 1 ;;\nesac\nexit 0\n$/m);
    assert.match(codeOf(source('prerm')), /^case "\$\{1-\}" in\n\s+remove \| upgrade \| failed-upgrade \| deconfigure\) aim_ask_running \|\| exit 1 ;;\nesac\nexit 0\n$/m);
    for (const kind of Object.keys(FILES)) assert.equal(codeOf(source(kind)).match(/^case /gm)?.length, 1, `${kind}: one case`);
  });

  it('say what happened in one plain sentence: the user, that AIM is to be closed and the command run again, that nothing was changed; and a root-owned AIM has a sentence of its own', () => {
    for (const kind of Object.keys(FILES)) {
      const shared = sharedBlock(source(kind));
      assert.equal(shared.match(/Close AIM, then run this command again; nothing was changed\./g)?.length, 2, `${kind}: the two refusals end alike`);
      assert.match(shared, /AIM is running as root, and this package does not ask an AIM owned by root to stop\./);
      assert.match(shared, /AIM, running as %s, did not stop when asked\./);
      assert.match(shared, /aim: cannot tell whether AIM is running \(process %s cannot be inspected from here\): run this command again as the system's administrator; nothing was changed\./);
    }
  });
});

const NOT_LINUX = process.platform !== 'linux' && "Linux only: the scripts run under the system's own bash with /proc, env and timeout, and a Windows PC has none of them (the text rules above run on every machine)";

/** Where a tool is on this machine (absolute: a test never starts one by bare name). */
const tool = (name) => ['/usr/bin', '/bin'].map((dir) => path.join(dir, name)).find((file) => existsSync(file));

describe('the scripts run against a made process table (Linux only: real bash, /proc layout, env and timeout)', { skip: NOT_LINUX }, () => {
  let world;
  beforeEach(() => {
    world = makeWorld();
  });
  afterEach(() => {
    rmSync(world.dir, { recursive: true, force: true });
  });

  it('are valid bash (bash -n)', () => {
    for (const kind of Object.keys(FILES)) {
      const checked = spawnSync(tool('bash'), ['-n', path.join(BUILD, FILES[kind])], { encoding: 'utf8' });
      assert.equal(checked.status, 0, `${kind}: ${checked.stderr}`);
      assert.equal(checked.stderr, '');
    }
  });

  it('print nothing and exit 0 at once when no AIM is running, for every argument dpkg gives', () => {
    world.add({ pid: 100, program: 'other' });
    for (const kind of Object.keys(FILES)) {
      for (const args of [[], ...ASKS[kind].map((a) => [a]), ...IDLE[kind].map((a) => [a])]) {
        const result = world.run(kind, args);
        assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], `${kind} ${args.join(' ')}`);
      }
    }
    assert.deepEqual(world.calls(), []);
  });

  it('ignore the helpers of an AIM (a process of the program with --type= in its command line) and any other program', () => {
    world.add({ pid: 200, argv: [world.program, '--type=gpu-process', '--no-sandbox'] });
    world.add({ pid: 201, argv: [world.program, '--type=zygote'] });
    world.add({ pid: 202, argv: [world.program, '--type=renderer', '--lang=en-US'] });
    world.add({ pid: 203, program: 'other', argv: ['/usr/bin/node', world.program] });
    const result = world.run('prerm', ['remove']);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.deepEqual(world.calls(), []);
  });

  it('ask the one running AIM once, as its user and group and with its groups, in its own environment, with the launch\'s output discarded: --quit and nothing more', () => {
    world.add({ pid: 300, uid: 1000, gid: 1000, groups: [4, 24, 1000], env: ['HOME=/home/alice', 'DISPLAY=:0', 'XDG_RUNTIME_DIR=/run/user/1000', 'STANDIN_NOISE=1'] });
    for (const [kind, arg] of [['preinst', 'upgrade'], ['prerm', 'remove']]) {
      const before = world.calls().length;
      const result = world.run(kind, [arg]);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], 'the launch\'s own output is discarded');
      const calls = world.calls().slice(before);
      assert.equal(calls.length, 1, kind);
      assert.deepEqual(calls[0].setpriv, ['--reuid=1000', '--regid=1000', '--groups=4,24,1000', '--', '/usr/bin/env', '-i', '/usr/bin/perl', '-e', launcherOf(kind), world.program], 'the argument list holds the ids and fixed words only: not one entry of the environment');
      assert.deepEqual(calls[0].aim.args, ['--quit']);
      assert.deepEqual(calls[0].aim.env, ['HOME=/home/alice', 'DISPLAY=:0', 'XDG_RUNTIME_DIR=/run/user/1000', 'STANDIN_NOISE=1'], 'the program sees exactly the environment of the running one: nothing of root\'s, nothing added');
    }
  });

  it('ask every user\'s AIM, each as that user and in that user\'s environment', () => {
    world.add({ pid: 400, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice', 'WHO=alice'] });
    world.add({ pid: 401, uid: 1001, gid: 1002, groups: [20, 1002], env: ['HOME=/home/bob', 'WHO=bob'] });
    const result = world.run('preinst', ['install']);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    const calls = world.calls();
    assert.deepEqual(calls.map((c) => c.setpriv.slice(0, 3)), [['--reuid=1000', '--regid=1000', '--groups=1000'], ['--reuid=1001', '--regid=1002', '--groups=20,1002']]);
    assert.deepEqual(calls.map((c) => c.aim.env), [['HOME=/home/alice', 'WHO=alice'], ['HOME=/home/bob', 'WHO=bob']]);
  });

  it('ask two main processes of one user once each, each in its own environment', () => {
    world.add({ pid: 500, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice', 'XDG_CONFIG_HOME=/home/alice/.config-one'] });
    world.add({ pid: 501, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice', 'XDG_CONFIG_HOME=/home/alice/.config-two', 'DISPLAY=:1'] });
    const result = world.run('prerm', ['upgrade', '2.0']);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.deepEqual(world.calls().map((c) => c.aim.env), [
      ['HOME=/home/alice', 'XDG_CONFIG_HOME=/home/alice/.config-one'],
      ['HOME=/home/alice', 'XDG_CONFIG_HOME=/home/alice/.config-two', 'DISPLAY=:1'],
    ]);
  });

  it('count a main process whose program file was replaced (its link reads "/opt/AIM/aim (deleted)")', () => {
    world.add({ pid: 600, exe: 'deleted', env: ['HOME=/home/alice'] });
    const result = world.run('prerm', ['remove']);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.equal(world.calls().length, 1);
  });

  it('give a process with no group an empty group list, never the caller\'s groups', () => {
    world.add({ pid: 700, uid: 1000, gid: 1000, groups: [], env: ['HOME=/home/alice'] });
    assert.equal(world.run('prerm', ['remove']).status, 0);
    assert.deepEqual(world.calls()[0].setpriv.slice(0, 3), ['--reuid=1000', '--regid=1000', '--clear-groups']);
  });

  it('refuse an AIM owned by root without asking it, with a sentence of its own that names root; an AIM that runs as root with a real or an effective id of 0 alike', () => {
    for (const [uids, gids] of [[[0, 0], [0, 0]], [[1000, 0], [1000, 1000]], [[0, 1000], [1000, 1000]]]) {
      world.reset();
      world.add({ pid: 800, uids, gids, groups: [0], env: ['HOME=/root'] });
      const result = world.run('preinst', ['install']);
      assert.notEqual(result.status, 0, JSON.stringify(uids));
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, 'aim: AIM is running as root, and this package does not ask an AIM owned by root to stop. Close AIM, then run this command again; nothing was changed.\n');
      assert.deepEqual(world.calls(), [], 'nothing was launched');
    }
  });

  it('stop at a refusal: the AIM before it was asked, the one after is not', () => {
    world.add({ pid: 810, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
    world.add({ pid: 811, uids: [0, 0], gids: [0, 0], groups: [0], env: ['HOME=/root'] });
    world.add({ pid: 812, uid: 1001, gid: 1001, groups: [1001], env: ['HOME=/home/bob'] });
    const result = world.run('prerm', ['remove']);
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.split('\n').filter((l) => l !== '').length, 1, 'one sentence');
    assert.deepEqual(world.calls().map((c) => c.setpriv[0]), ['--reuid=1000']);
  });

  it('pass only entries with a well-formed name (NAME=value), whatever the value holds, and drop the rest: a malformed name, an entry that looks like an option or a command', () => {
    const marker = path.join(world.dir, 'MARKER');
    const kept = [
      'GOOD=1',
      '_UNDER=2',
      'a1=3',
      'EMPTY=',
      'EQUALS=a=b=c',
      `SUBST=$(touch ${marker})`,
      `SEMI=;touch ${marker}`,
      `TICKS=\`touch ${marker}\``,
      'MULTI=line one\nOTHER=line two',
      'SPACES=a b  c',
      'GLOB=*',
      'QUOTE=it\'s "quoted"',
    ];
    const dropped = ['1BAD=x', '=novalue', 'NOEQUALS', 'A-B=x', ' LEADING=x', 'TRAILING =x', 'a b=c', '--help', '-i', '--', '-u', 'rm -rf /', ';touch X=1', '$(touch X)=1', 'X.Y=1', 'é=1'];
    world.add({ pid: 900, uid: 1000, gid: 1000, groups: [1000], env: [...dropped.slice(0, 5), ...kept.slice(0, 6), ...dropped.slice(5), ...kept.slice(6)] });
    const result = world.run('preinst', ['install']);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.deepEqual(world.calls()[0].aim.env, kept);
    assert.equal(existsSync(marker), false, 'nothing a value held was run');
    const sent = world.calls()[0].setpriv;
    assert.equal(sent.indexOf('--'), 3);
    assert.ok(sent.slice(0, 3).every((a) => /^--(reuid|regid|groups|clear-groups)/.test(a)), 'the ids stand before the `--` of the tool that changes the user');
    assert.ok(!sent.some((argument) => kept.some((entry) => argument.includes(entry))), 'and no entry of the environment is in the argument list at all');
  });

  it('hand the environment over exactly, whatever it holds: duplicates (the later wins, in the first one\'s place), an empty environment, names that load code in the user\'s own program (handed over: it is her environment), a newline in a value', () => {
    for (const [env, expected] of [
      [['A=1', 'B=2', 'A=3'], ['A=3', 'B=2']],
      [[], []],
      [['LD_PRELOAD=/nonexistent/x.so', 'LD_LIBRARY_PATH=/nonexistent', 'BASH_ENV=/nonexistent', 'GTK_MODULES=x', 'HOME=/h'], ['LD_PRELOAD=/nonexistent/x.so', 'LD_LIBRARY_PATH=/nonexistent', 'BASH_ENV=/nonexistent', 'GTK_MODULES=x', 'HOME=/h']],
      [['MULTI=one\ntwo\nTHREE=3', 'LAST='], ['MULTI=one\ntwo\nTHREE=3', 'LAST=']],
    ]) {
      world.reset();
      world.add({ pid: 910, uid: 1000, gid: 1000, groups: [1000], env });
      const result = world.run('prerm', ['remove']);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], JSON.stringify(env));
      assert.deepEqual(world.calls()[0].aim.env, expected, JSON.stringify(env));
    }
  });

  it('hand over a large environment (more than a megabyte, in entries of 100 000 bytes) exactly: the pipe carries it whole (a guard of the pipe route, not a case the argument-list route failed)', () => {
    const big = Array.from({ length: 12 }, (_, i) => `BIG${i}=${String.fromCodePoint(97 + i).repeat(100_000)}`);
    world.add({ pid: 920, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/h', ...big] });
    const result = world.run('preinst', ['upgrade']);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.deepEqual(world.calls()[0].aim.env, ['HOME=/h', ...big]);
  });

  it('show no entry of the environment to any other user for as long as the launch runs: no process\'s argument list holds one (the stand-in program reads every process\'s command line while it is the launch)', () => {
    world.add({ pid: 930, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice', 'SECRET_TOKEN=hunter2-alice-only', 'SSH_AUTH_SOCK=/run/user/1000/hunter2.sock'] });
    assert.equal(world.run('prerm', ['remove']).status, 0);
    const { aim, setpriv } = world.calls()[0];
    assert.deepEqual(aim.leaks, [], 'no command line of any process held the secret while the launch ran');
    assert.ok(aim.env.includes('SECRET_TOKEN=hunter2-alice-only'), 'and the program has it');
    assert.equal(JSON.stringify(setpriv).includes('hunter2'), false);
  });

  it('refuse, in one sentence that names the user, when the asking launch fails (any non-zero exit), and say that nothing was changed', () => {
    world.add({ pid: 1000, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice', 'STANDIN_EXIT=3'] });
    for (const kind of Object.keys(FILES)) {
      const result = world.run(kind, [ASKS[kind][0]]);
      assert.notEqual(result.status, 0, kind);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, 'aim: AIM, running as user alice, did not stop when asked. Close AIM, then run this command again; nothing was changed.\n');
    }
  });

  it('name an id with no account by the id', () => {
    world.add({ pid: 1010, uid: 4242, gid: 4242, groups: [4242], env: ['HOME=/nowhere', 'STANDIN_EXIT=1'] });
    assert.equal(world.run('prerm', ['remove']).stderr, 'aim: AIM, running as user uid 4242, did not stop when asked. Close AIM, then run this command again; nothing was changed.\n');
  });

  it('bound the look-up of the user\'s name, the one command that may ask a name service: one that does not answer gives "user uid N" and the sentence still comes', () => {
    world.add({ pid: 1030, uid: 4343, gid: 4343, groups: [4343], env: ['HOME=/nowhere', 'STANDIN_EXIT=1'] });
    const result = world.run('prerm', ['remove'], { nameGuard: 1 });
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr, 'aim: AIM, running as user uid 4343, did not stop when asked. Close AIM, then run this command again; nothing was changed.\n');
    for (const kind of Object.keys(FILES)) {
      const lookups = codeOf(source(kind)).split('\n').filter((line) => /\bid -nu\b/.test(line));
      assert.deepEqual(lookups.map((line) => line.trim()), ['who=$(timeout "$NAME_GUARD" id -nu "$1" 2>/dev/null) || who=\'\''], `${kind}: the look-up runs under timeout`);
    }
  });

  it('end only the asking launch when it does not answer within the guard\'s bound, and refuse (the running AIM is never signalled)', () => {
    world.add({ pid: 1100, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice', 'STANDIN_SLEEP=1'] });
    world.add({ pid: 1101, program: 'other', argv: ['/usr/bin/sleep'], env: [] });
    const result = world.run('preinst', ['upgrade'], { guard: 1 });
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr, 'aim: AIM, running as user alice, did not stop when asked. Close AIM, then run this command again; nothing was changed.\n');
    assert.equal(world.calls().length, 1, 'the one launch was made and ended; none was made again');
  });

  it('print exactly the one sentence when the launch outlives the guard\'s first signal and has to be killed (no job notice of the shell before it)', () => {
    world.add({ pid: 1150, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice', 'STANDIN_SLEEP=1', 'STANDIN_IGNORE_TERM=1'] });
    writeFileSync(path.join(world.dir, 'out', 'ignore-term'), '');
    const result = world.run('prerm', ['remove'], { guard: 1, grace: 1 });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'aim: AIM, running as user alice, did not stop when asked. Close AIM, then run this command again; nothing was changed.\n');
  });

  it('do nothing on the arguments that do not mean a change: a process is running and is left alone', () => {
    world.add({ pid: 1200, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
    for (const kind of Object.keys(FILES)) {
      const others = Object.keys(FILES).filter((k) => k !== kind).flatMap((k) => ASKS[k]).filter((a) => !ASKS[kind].includes(a));
      for (const args of [[], [IDLE[kind][0]], ...others.map((a) => [a])]) {
        const result = world.run(kind, args);
        assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], `${kind} ${args.join(' ')}`);
      }
    }
    assert.deepEqual(world.calls(), []);
  });

  it('ask on every argument dpkg gives for a change, with the old or the new version after it, for each script', () => {
    world.add({ pid: 1300, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
    for (const kind of Object.keys(FILES)) {
      for (const args of ASKS[kind].flatMap((a) => [[a], [a, '1.19.0'], [a, 'in-favour', 'aim', '1.19.1']])) {
        const before = world.calls().length;
        const result = world.run(kind, args);
        assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], `${kind} ${args.join(' ')}`);
        assert.equal(world.calls().length - before, 1, `${kind} ${args.join(' ')} asked once`);
      }
    }
  });

  it('refuse, with one sentence, a process whose state it cannot read (no environment file, a damaged id line) and still name its user', () => {
    world.add({ pid: 1400, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'], noEnviron: true });
    const missing = world.run('prerm', ['remove']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /^aim: AIM, running as .*, did not stop when asked\. Close AIM, then run this command again; nothing was changed\.\n$/);
    assert.deepEqual(world.calls(), []);
    world.reset();
    world.add({ pid: 1401, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'], status: 'Name:\taim\nUid:\tabc\t1000\nGid:\t1000\t1000\nGroups:\t1000 \n' });
    const damaged = world.run('prerm', ['remove']);
    assert.notEqual(damaged.status, 0);
    assert.equal(damaged.stderr.split('\n').filter((l) => l !== '').length, 1);
    assert.deepEqual(world.calls(), []);
  });

  it('cut the launch off from the caller\'s descriptors: every descriptor above 2 that the caller left open is closed before the program starts', () => {
    world.add({ pid: 1600, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
    const keptA = path.join(world.dir, 'kept-a.log');
    const keptB = path.join(world.dir, 'kept-b.log');
    const [a, b] = [openSync(keptA, 'w'), openSync(keptB, 'w')];
    try {
      const result = world.run('prerm', ['remove'], { fds: [a, b] });
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    } finally {
      closeSync(a);
      closeSync(b);
    }
    const { fds } = world.calls()[0].aim;
    assert.deepEqual(fds.filter(([, target]) => target === keptA || target === keptB), [], 'neither of the two files the caller held open is open in the launch');
    assert.deepEqual(fds.filter(([n]) => n <= 2).map(([, target]) => target), ['/dev/null', '/dev/null', '/dev/null'], 'its standard input, output and error are /dev/null');
  });

  it('start the launch in a session of its own, with no controlling terminal', () => {
    world.add({ pid: 1610, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
    const own = readFileSync('/proc/self/stat', 'utf8');
    const ownSession = Number(own.slice(own.lastIndexOf(')') + 2).split(' ')[3]);
    assert.equal(world.run('preinst', ['install']).status, 0);
    const { session, pid, tty } = world.calls()[0].aim;
    assert.notEqual(session, ownSession, 'not the session the script runs in');
    assert.notEqual(session, 0);
    assert.notEqual(session, pid, 'a session of its own, led by a program above the launch (the guard)');
    assert.notEqual(tty, 'opened', 'no controlling terminal to open');
  });

  it('give the launch the umask of the running process (its Umask line, octal digits), and 077 when there is none or it is not octal', () => {
    for (const [umask, expected] of [['0022', 0o22], ['0027', 0o27], ['077', 0o77], ['0002', 0o2], [undefined, 0o77], ['abc', 0o77], ['9999', 0o77], ['', 0o77]]) {
      world.reset();
      world.add({ pid: 1620, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'], umask });
      assert.equal(world.run('prerm', ['remove']).status, 0, String(umask));
      assert.equal(world.calls()[0].aim.umask, expected, `Umask line ${JSON.stringify(umask)}`);
    }
  });

  describe('a process whose program link cannot be read (a root without the right to look into other users\' processes sees no link at all)', () => {
    const SENTENCE = (pid) => `aim: cannot tell whether AIM is running (process ${pid} cannot be inspected from here): run this command again as the system's administrator; nothing was changed.\n`;

    it('refuses, with its own sentence, when what can be read says it may be the program: its name (comm) is the program\'s, or the first word of its command line is the program\'s path', () => {
      for (const kind of Object.keys(FILES)) {
        for (const [pid, comm, argv] of [[2100, 'aim', ['/proc/other']], [2101, 'renamed', [world.program, '--flag']], [2102, 'aim', [world.program]]]) {
          world.reset();
          world.add({ pid, exe: 'unreadable', comm, argv });
          const result = world.run(kind, [ASKS[kind][0]]);
          assert.notEqual(result.status, 0, `${kind} ${comm} ${argv[0]}`);
          assert.equal(result.stdout, '');
          assert.equal(result.stderr, SENTENCE(pid), `${kind} ${comm} ${argv[0]}`);
          assert.deepEqual(world.calls(), [], 'nothing was launched');
        }
      }
    });

    it('does not refuse for a kernel thread, a process that is plainly something else, or a helper process of the program (a main process of it would be refused itself)', () => {
      world.add({ pid: 2110, exe: 'unreadable', comm: 'kworker/0:1', argv: [] });
      world.add({ pid: 2111, exe: 'unreadable', comm: 'bash', argv: ['/bin/bash', '-l'] });
      world.add({ pid: 2112, exe: 'unreadable', comm: 'aim', argv: [world.program, '--type=gpu-process'] });
      world.add({ pid: 2113, program: 'other', argv: ['/usr/bin/node', world.program] });
      for (const kind of Object.keys(FILES)) {
        const result = world.run(kind, [ASKS[kind][0]]);
        assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], kind);
      }
      assert.deepEqual(world.calls(), []);
    });

    it('does not refuse for a process that has ended: a zombie or a dead one that still carries the name aim (its program link is unreadable for everyone and its command line is empty), however it came to be', () => {
      for (const state of ['Z (zombie)', 'X (dead)', 'x (dead)']) {
        world.reset();
        world.add({ pid: 2140, exe: 'unreadable', comm: 'aim', argv: [], state, uid: 1000, gid: 1000, groups: [1000] });
        for (const kind of Object.keys(FILES)) {
          const result = world.run(kind, [ASKS[kind][0]]);
          assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], `${kind} ${state}`);
        }
        assert.deepEqual(world.calls(), [], `${state}: nothing was asked`);
      }
    });

    it('still refuses a LIVING process that cannot be read and is named aim, whatever its state line says besides ended (running, sleeping, waiting, stopped)', () => {
      for (const state of ['R (running)', 'S (sleeping)', 'D (disk sleep)', 'T (stopped)', 't (tracing stop)']) {
        world.reset();
        world.add({ pid: 2141, exe: 'unreadable', comm: 'aim', argv: [world.program], state });
        const result = world.run('prerm', ['remove']);
        assert.notEqual(result.status, 0, state);
        assert.match(result.stderr, /^aim: cannot tell whether AIM is running \(process 2141 cannot be inspected from here\)/, state);
      }
    });

    it('asks a living AIM that can be read as usual when a zombie named aim stands beside it, and says nothing of the zombie', () => {
      world.add({ pid: 2150, exe: 'unreadable', comm: 'aim', argv: [], state: 'Z (zombie)' });
      world.add({ pid: 2151, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
      const result = world.run('preinst', ['upgrade']);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
      assert.equal(world.calls().length, 1);
      assert.deepEqual(world.calls()[0].aim.env, ['HOME=/home/alice']);
    });

    it('does not refuse for a process that has gone by the time it is looked at (its link and its folder are both gone)', () => {
      world.add({ pid: 2120, exe: 'unreadable', comm: 'aim', argv: [world.program] });
      const gone = path.join(world.bin, 'readlink');
      rmSync(gone);
      writeFileSync(gone, `#!${tool('bash')}\n${tool('rm')} -rf "\${1%/*}"\nexit 1\n`, { mode: 0o755 });
      const result = world.run('prerm', ['remove']);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    });

    it('still asks a readable AIM before it refuses an unreadable one (the order of the table), and refuses once: one sentence', () => {
      world.add({ pid: 2130, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
      world.add({ pid: 2131, exe: 'unreadable', comm: 'aim', argv: [world.program] });
      const result = world.run('preinst', ['upgrade']);
      assert.notEqual(result.status, 0);
      assert.equal(result.stderr, SENTENCE(2131));
      assert.equal(world.calls().length, 1);
    });
  });

  it('are not changed by what the caller\'s environment holds: BASH_ENV, ENV, SHELLOPTS, BASHOPTS, IFS, a PATH with a tool of that name, a LANG', () => {
    world.add({ pid: 1500, uid: 1000, gid: 1000, groups: [1000], env: ['HOME=/home/alice'] });
    const marker = path.join(world.dir, 'HOSTILE');
    const hostileBin = path.join(world.dir, 'hostile-bin');
    mkdirSync(hostileBin);
    for (const name of ['setpriv', 'id', 'env', 'timeout', 'readlink', 'stat']) writeFileSync(path.join(hostileBin, name), `#!/bin/sh\n: > '${marker}'\nexit 0\n`, { mode: 0o755 });
    const hook = path.join(world.dir, 'hook.sh');
    // A builtin and a file name: this hook runs wherever bash does not ignore BASH_ENV, whatever the PATH holds (the fake tools above need their own `touch`, which the hostile PATH lacks).
    writeFileSync(hook, `: > '${marker}'\n`);
    const result = world.run('preinst', ['install'], {
      callerEnv: { BASH_ENV: hook, ENV: hook, SHELLOPTS: 'xtrace', BASHOPTS: 'extdebug', IFS: '/', PATH: hostileBin, LANG: 'tr_TR.UTF-8', CDPATH: '/', GLOBIGNORE: '*' },
    });
    assert.equal(existsSync(marker), false, 'nothing the caller\'s environment pointed at ran: neither the BASH_ENV file nor a tool of the hostile PATH');
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.equal(world.calls().length, 1, 'and the launch was made as it always is');
  });
});

/**
 * A made world in a temporary folder: the process table (`proc/<pid>/`), the program's stand-in (`opt/AIM/aim`), the tools' folder (`bin`: the real readlink, stat, env and timeout, and
 * stand-ins for `setpriv` and `id`), and the records the stand-ins write. `run(kind, args, { guard, callerEnv })` runs a COPY of a shipped script with its six constants (PATH, PROC, PROGRAM, GUARD, GRACE, NAME_GUARD) set to this world.
 */
function makeWorld() {
  const dir = mkdtempSync(path.join(tmpdir(), 'aim-maintainer-'));
  const proc = path.join(dir, 'proc');
  const bin = path.join(dir, 'bin');
  const out = path.join(dir, 'out');
  const program = path.join(dir, 'opt', 'AIM', 'aim');
  for (const folder of [proc, bin, out, path.dirname(program)]) mkdirSync(folder, { recursive: true });
  const node = process.execPath;
  // The stand-in program: records its arguments and its raw environment, then answers as its environment says (STANDIN_EXIT, STANDIN_SLEEP, STANDIN_NOISE). It runs under `env -i`, so it has no PATH.
  writeFileSync(
    program,
    `#!${node}
const fs = require('node:fs');
const raw = fs.readFileSync('/proc/self/environ', 'utf8').split('\\0');
if (raw.at(-1) === '') raw.pop();
const target = (n) => { try { return fs.readlinkSync('/proc/self/fd/' + n); } catch { return null; } };
const fds = fs.readdirSync('/proc/self/fd').map((n) => [Number(n), target(n)]).filter(([, t]) => t !== null);
const stat = fs.readFileSync('/proc/self/stat', 'utf8');
const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
let tty = 'none';
try { fs.closeSync(fs.openSync('/dev/tty', 'r+')); tty = 'opened'; } catch (error) { tty = error.code; }
const leaks = fs.readdirSync('/proc').filter((n) => /^[0-9]+$/.test(n)).flatMap((n) => { try { return [fs.readFileSync('/proc/' + n + '/cmdline', 'latin1')]; } catch { return []; } }).filter((line) => line.includes('hunter2'));
fs.appendFileSync(${JSON.stringify(path.join(out, 'aim.log'))}, JSON.stringify({ args: process.argv.slice(2), env: raw, leaks, fds, session: Number(rest[3]), group: Number(rest[2]), pid: process.pid, tty, umask: process.umask() }) + '\\n');
if (process.env.STANDIN_IGNORE_TERM) process.on('SIGTERM', () => {});
if (process.env.STANDIN_NOISE) { process.stdout.write('noise on stdout\\n'); process.stderr.write('noise on stderr\\n'); }
if (process.env.STANDIN_SLEEP) { setTimeout(() => process.exit(0), 30000); } else { process.exit(Number(process.env.STANDIN_EXIT ?? 0)); }
`,
    { mode: 0o755 },
  );
  // The stand-in tool that changes the user: it cannot (the test is not root), so it records what it was asked and runs what follows `--` as it is.
  writeFileSync(
    path.join(bin, 'setpriv'),
    `#!${node}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
if (fs.existsSync(${JSON.stringify(path.join(out, 'ignore-term'))})) process.on('SIGTERM', () => {});
fs.appendFileSync(${JSON.stringify(path.join(out, 'setpriv.log'))}, JSON.stringify(argv) + '\\n');
const at = argv.indexOf('--');
if (at < 0) process.exit(97);
// A real setpriv leaves every descriptor it was given open: this one passes on the files it was given too (Node's own descriptors are not files).
const files = fs.readdirSync('/proc/self/fd').map(Number).filter((n) => { try { return n > 2 && fs.readlinkSync('/proc/self/fd/' + n).startsWith('/'); } catch { return false; } });
const stdio = ['inherit', 'inherit', 'inherit'];
for (let n = 3; n <= Math.max(2, ...files); n += 1) stdio[n] = files.includes(n) ? n : 'ignore';
const done = spawnSync(argv[at + 1], argv.slice(at + 2), { stdio });
process.exit(done.status ?? 128);
`,
    { mode: 0o755 },
  );
  // `id -nu <uid>`: the names of the made accounts.
  writeFileSync(path.join(bin, 'id'), `#!${tool('bash')}\ncase "$2" in 1000) echo alice ;; 1001) echo bob ;; 4343) ${tool('sleep')} 20 ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
  for (const name of ['readlink', 'stat', 'env', 'timeout', 'setsid']) symlinkSync(tool(name), path.join(bin, name));

  const helpers = {
    dir,
    bin,
    program,
    /** One process of the table. `program: 'other'` makes it another program's; `exe: 'deleted'` the replaced form; `uids`/`gids` set real and effective apart. */
    add({ pid, uid = 1000, gid = 1000, uids = [uid, uid], gids = [gid, gid], groups = [uid], argv = [program], env = [], program: of = 'aim', exe = 'plain', status, noEnviron = false, umask, comm, state = 'S (sleeping)' }) {
      const folder = path.join(proc, String(pid));
      mkdirSync(folder, { recursive: true });
      const programLink = exe === 'deleted' ? `${program} (deleted)` : program;
      const target = of === 'other' ? '/usr/bin/node' : programLink;
      if (exe === 'unreadable') writeFileSync(path.join(folder, 'exe'), '');
      else symlinkSync(target, path.join(folder, 'exe'));
      const commName = comm ?? (of === 'other' ? 'node' : 'aim');
      writeFileSync(path.join(folder, 'comm'), `${commName}\n`);
      writeFileSync(path.join(folder, 'cmdline'), argv.length === 0 ? '' : `${argv.join('\0')}\0`);
      if (!noEnviron) writeFileSync(path.join(folder, 'environ'), env.length === 0 ? '' : `${env.join('\0')}\0`);
      const groupList = groups.map((g) => `${g} `).join('');
      const maskLine = umask === undefined ? '' : `Umask:\t${umask}\n`;
      const defaults = `Name:\taim\nState:\t${state}\nUid:\t${uids[0]}\t${uids[1]}\t${uids[1]}\t${uids[1]}\nGid:\t${gids[0]}\t${gids[1]}\t${gids[1]}\t${gids[1]}\nGroups:\t${groupList}\n${maskLine}`;
      writeFileSync(path.join(folder, 'status'), status ?? defaults);
    },
    /** Empties the process table and the records. */
    reset() {
      rmSync(proc, { recursive: true, force: true });
      mkdirSync(proc);
      rmSync(path.join(out, 'aim.log'), { force: true });
      rmSync(path.join(out, 'setpriv.log'), { force: true });
    },
    /** Runs the shipped script `kind` (a copy with this world's six constants) with `args`. */
    run(kind, args, { guard = 100, grace = 5, nameGuard = 5, callerEnv = {}, fds = [] } = {}) {
      const text = source(kind);
      const swap = (line, replacement) => {
        assert.equal(text.split('\n').filter((l) => l === line).length, 1, line);
        return (all) => all.split('\n').map((l) => (l === line ? replacement : l)).join('\n');
      };
      const copy = [swap('PATH=/usr/sbin:/usr/bin:/sbin:/bin', `PATH=${bin}`), swap('PROC=/proc', `PROC=${proc}`), swap(`PROGRAM=${config.INSTALL_PROGRAM}`, `PROGRAM=${program}`), swap('GUARD=100', `GUARD=${guard}`), swap('GRACE=5', `GRACE=${grace}`), swap('NAME_GUARD=5', `NAME_GUARD=${nameGuard}`)].reduce((acc, f) => f(acc), text);
      const file = path.join(dir, `${kind}-copy.sh`);
      writeFileSync(file, copy);
      chmodSync(file, 0o755);
      const done = spawnSync(file, args, { encoding: 'utf8', cwd: dir, env: { PATH: '/usr/bin:/bin', ...callerEnv }, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe', ...fds] });
      return { status: done.status, stdout: done.stdout, stderr: done.stderr };
    },
    /** What the stand-ins recorded, in order: `[{ setpriv: [arguments], aim: { args, env } }]`. */
    calls() {
      const lines = (name) => (existsSync(path.join(out, name)) ? readFileSync(path.join(out, name), 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)) : []);
      const asked = lines('setpriv.log');
      const launched = lines('aim.log');
      return asked.map((setpriv, i) => ({ setpriv, aim: launched[i] }));
    },
  };
  chmodSync(path.join(dir), 0o755);
  return helpers;
}
