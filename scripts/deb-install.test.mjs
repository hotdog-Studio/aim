// Tests for scripts/deb-install.mjs and scripts/deb-install-test.sh (design 6.10, Task 231): the install test of `preflight:deb`. Every requirement is judged here from the output the script prints, as text,
// on every machine; the script itself, which only a container can run for real, has its syntax and its output grammar proven on Linux with stand-ins for apt and dpkg (the group posix-processes of
// scripts/platform-skips.json). Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NOCAP_STEPS, STEP_NAMES, cannotTellSentence, installRequirementsFor, parseSteps, refusalSentence } from './deb-install.mjs';
import { OPTIONS, PID, UBUNTU, VERSION, goodSteps, stepsOf } from './test-deb-install-output.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const SCRIPT = readFileSync(path.join(ROOT, 'scripts', 'deb-install-test.sh'), 'utf8');
const NOT_LINUX = process.platform !== 'linux' && 'Linux only: bash, /proc and the system\'s own programs run the script (its grammar is judged over recorded text on every machine)';

const failing = (map, options = OPTIONS) => installRequirementsFor(stepsOf(map), options).filter((one) => !one.ok);
const changed = (changes) => {
  const map = goodSteps();
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) map.delete(name);
    else map.set(name, value);
  }
  return map;
};

describe('the output of the script, read', () => {
  it('splits it into steps, each with what it printed and its exit code; a step that was cut off has none', () => {
    const steps = parseSteps('noise\n\n@@STEP a\nline 1\nline 2\n@@RC a 0\n\n@@STEP b\nbad\n@@RC b 100\n\n@@STEP c\nhalf');
    assert.deepEqual([...steps], [['a', { out: 'line 1\nline 2', rc: 0 }], ['b', { out: 'bad', rc: 100 }], ['c', { out: 'half', rc: undefined }]]);
  });

  it('keeps a marker that a step prints inside its text only when it is at the start of a line of its own', () => {
    const steps = parseSteps('@@STEP a\n@@RC b 1\n@@RC a 0\n');
    assert.equal(steps.get('a').rc, 0);
  });
});

describe('a good run of the install test', () => {
  it('passes every requirement, for debian:12 with the case without the capability, and for ubuntu:24.04 without it', () => {
    const results = installRequirementsFor(stepsOf(goodSteps()), OPTIONS);
    assert.deepEqual(results.filter((one) => !one.ok), []);
    assert.ok(results.some((one) => one.text.startsWith('without CAP_SYS_PTRACE')));
    const ubuntu = goodSteps();
    ubuntu.set('os', ['OS Ubuntu 24.04.1 LTS\nARCH amd64\nUID 0\nCapEff:\t00000000a80c25fb', 0]);
    for (const name of NOCAP_STEPS) ubuntu.delete(name);
    const results2 = installRequirementsFor(stepsOf(ubuntu), UBUNTU);
    assert.deepEqual(results2.filter((one) => !one.ok), []);
    assert.equal(results2.length, results.length - 1, 'the case without the capability is debian:12\'s alone');
  });

  it('has a line for each requirement of the ruling: the five tools, apt, the distribution\'s own aim, the install, the state, the program, ldd, the sandbox mode, Node, the links, the idle install and scripts, the zombie, the stand-in, the refused install and removal, the ended stand-in, the clean install, the removal, the data, the purge', () => {
    const texts = installRequirementsFor(stepsOf(goodSteps()), OPTIONS).map((one) => one.text);
    for (const part of ['a fresh debian:12 container, root, with CAP_SYS_PTRACE', 'the five programs of the maintainer scripts', 'apt-get update ends 0', 'the distribution offers no package of its own named aim (apt-cache policy aim shows: nothing',
      'apt-get install --no-install-recommends', 'the package is installed, at version 1.19.8', '/usr/bin/aim resolves to it', 'ldd of every ELF file at the top of /opt/AIM (3 of them)', "chrome-sandbox is owned by root:root with the mode the packager's rule gives",
      'the bundled Node answers v24.22.3', 'no link in /opt/AIM leads nowhere, but the 1 the build folder already had', 'an install of the same package again, with nothing running', 'the two AIM scripts', 'a zombie named aim', 'the zombie is collected',
      `the stand-in (a copy of sleep at /opt/AIM/aim, pid ${PID}) runs as`, 'setpriv, with the options the maintainer scripts use', 'an install over the running stand-in FAILS', 'after the refused install', 'a removal over the running stand-in FAILS', 'after the refused removal', 'without CAP_SYS_PTRACE',
      'the stand-in, ended by the test', 'installing again, cleanly', 'apt-get remove succeeds', 'a data folder made in the test user', 'apt-get purge succeeds', 'the script ran to its end']) {
      assert.ok(texts.some((text) => text.includes(part)), part);
    }
  });
});

describe('what a bad run is told', () => {
  it('a container that is not the one asked for, not root, or without the one added capability', () => {
    const wrongOs = failing(changed({ os: ['OS Ubuntu 24.04.1 LTS\nARCH amd64\nUID 0\nCapEff:\t00000000a80c25fb', 0] }));
    assert.match(wrongOs[0].detail, /the container says it is "Ubuntu 24\.04\.1 LTS", not debian:12/);
    const plain = failing(changed({ os: ['OS Debian GNU/Linux 12 (bookworm)\nARCH amd64\nUID 1000\nCapEff:\t00000000a80425fb', 0] }));
    assert.match(plain[0].detail, /the user is 1000, not root; CapEff 00000000a80425fb has no CAP_SYS_PTRACE: the capability was not added/);
  });

  it('a missing tool is named with the Debian package that holds it, and a program part a runs by its absolute path that is not there', () => {
    const found = failing(changed({ tools: ['TOOL setsid /usr/bin/setsid\nTOOL timeout /usr/bin/timeout\nMISSING setpriv util-linux\nTOOL env /usr/bin/env\nMISSING perl perl-base\nABSOLUTE /usr/bin/env ok\nABSOLUTE /usr/bin/perl missing', 0] }));
    assert.equal(found.length, 1);
    assert.equal(found[0].detail, 'setpriv is missing: it is in the Debian package util-linux, which is essential; perl is missing: it is in the Debian package perl-base, which is essential; /usr/bin/perl is missing: part a\'s scripts run it by that path');
  });

  it('a candidate from the distribution fails the stage with a sentence, and says what policy shows; a policy that lists no candidate (none) does not', () => {
    const policy = 'aim:\n  Installed: (none)\n  Candidate: 2.0-1\n  Version table:\n     2.0-1 500\n        500 http://deb.debian.org/debian bookworm/main amd64 Packages';
    const found = failing(changed({ policy: [policy, 0] }));
    assert.match(found[0].detail, /the distribution offers a package named aim \(Candidate: 2\.0-1\): the install test would not be about this package; apt-cache policy shows: aim: \/ {3}Installed: \(none\) \/ {3}Candidate: 2\.0-1/);
    assert.deepEqual(failing(changed({ policy: ['aim:\n  Installed: (none)\n  Candidate: (none)\n  Version table:', 0] })), []);
  });

  it('an apt-get update or install that failed says how its output ended; a package that is not installed at the version says what its state is', () => {
    const found = failing(changed({ 'apt-update': ['E: Failed to fetch http://deb.debian.org/debian/dists/bookworm/InRelease  Connection timed out', 100], install: ['E: Unable to correct problems, you have held broken packages.', 100], state: ['STATE install ok installed|1.19.8-4242', 0] }));
    assert.equal(found.length, 3);
    assert.match(found[0].detail, /apt-update ended with 100: E: Failed to fetch/);
    assert.match(found[1].detail, /install ended with 100: E: Unable to correct problems/);
    assert.match(found[2].detail, /the state is "install ok installed\|1\.19\.8-4242", not "install ok installed" at 1\.19\.8/);
  });

  it('a program that is not executable and a link that leads elsewhere', () => {
    const found = failing(changed({ program: ['PROGRAM not-executable\nLINK /usr/bin/other\nSHA ' + 'a'.repeat(64), 0] }));
    assert.equal(found[0].detail, '/opt/AIM/aim is not an executable file; /usr/bin/aim resolves to "/usr/bin/other"');
  });

  it('a library that ldd cannot find is named with its file, and fewer than two ELF files looked at is not a pass', () => {
    const found = failing(changed({ ldd: ['ELF /opt/AIM/aim\n\tlibgtk-3.so.0 => not found\n\tlibc.so.6 => /lib/libc.so.6\nELF /opt/AIM/chrome-sandbox\n\tlibnss3.so => not found\nELF-COUNT 2', 0] }));
    assert.equal(found[0].detail, '/opt/AIM/aim: libgtk-3.so.0 => not found; /opt/AIM/chrome-sandbox: libnss3.so => not found');
    assert.match(failing(changed({ ldd: ['ELF-COUNT 0', 0] }))[0].detail, /only 0 ELF file\(s\) were looked at/);
  });

  it('a sandbox helper with the other case\'s mode, or another owner; in a container where user namespaces work the rule says 755', () => {
    assert.match(failing(changed({ sandbox: ['RULE set-uid 4755\nMODE 755 root:root', 0] }))[0].detail, /the mode is 755, the rule gives 4755/);
    assert.match(failing(changed({ sandbox: ['RULE user-namespaces 755\nMODE 4755 node:node', 0] }))[0].detail, /the mode is 4755, the rule gives 755; the owner is node:node/);
    assert.deepEqual(failing(changed({ sandbox: ['RULE user-namespaces 755\nMODE 755 root:root', 0] })), []);
    assert.match(installRequirementsFor(stepsOf(changed({ sandbox: ['RULE user-namespaces 755\nMODE 755 root:root', 0] })), OPTIONS).find((one) => one.text.startsWith('chrome-sandbox')).text, /because user namespaces are usable here/);
  });

  it('a Node that answers another version, and a link that leads nowhere beyond the build folder\'s own', () => {
    const found = failing(changed({ node: ['v22.1.0', 0], dangling: ['/opt/AIM/resources/aim/tools/linux-x64/hugin/lib/gone.so\n/opt/AIM/resources/app/broken\nDANGLING-DONE', 0] }));
    assert.match(found[0].detail, /node --version printed "v22\.1\.0" \(exit 0\), expected v24\.22\.3/);
    assert.equal(found[1].detail, '/opt/AIM/resources/app/broken leads nowhere');
  });

  it('a second install that fails or prints a line of the AIM scripts, and scripts that print something when nothing runs', () => {
    const found = failing(changed({ 'reinstall-idle': ['aim: cannot tell whether AIM is running (process 5 cannot be inspected from here)', 1], 'idle-preinst': ['aim: something', 0], 'idle-prerm': ['', 3] }));
    assert.equal(found.length, 2);
    assert.match(found[0].detail, /reinstall-idle ended with 1.*a line of the AIM scripts/);
    assert.equal(found[1].detail, 'idle-preinst printed: aim: something; idle-prerm ended with 3');
  });

  it('a zombie that could not be made, one a script refuses over, and one that nothing collects', () => {
    assert.match(failing(changed({ zombie: ['ZOMBIE none parent=1', 0] }))[0].detail, /no zombie could be made/);
    assert.match(failing(changed({ 'zombie-prerm': [cannotTellSentence(215), 1] }))[0].detail, /zombie-prerm ended with 1; zombie-prerm printed: aim: cannot tell/);
    assert.match(failing(changed({ 'zombie-end': ['ZOMBIE-NOW  215', 0] }))[0].detail, /a zombie \(215\) is still there: nothing collected it/);
  });

  it('a stand-in that did not start, started as another user, or a test user that could not be made', () => {
    assert.match(failing(changed({ standin: ['STANDIN none', 0] }))[0].detail, /did not start as a process of the program/);
    assert.match(failing(changed({ standin: [`STANDIN ${PID}\nUid:\t0\t0\t0\t0\nState:\tS (sleeping)`, 0] }))[0].detail, /Uid line is "0\t0\t0\t0", not 1000/);
    assert.match(failing(changed({ user: ['useradd: cannot lock /etc/passwd', 1] }))[0].detail, /the test user could not be made: useradd: cannot lock/);
  });

  it('an identity switch that did not happen (still root), one that left more groups, and one that setpriv refused', () => {
    assert.match(failing(changed({ switch: ['uid=0(root) gid=0(root) groups=0(root)', 0] }))[0].detail, /the uid is 0\(root\), the test user's is 1000\(aimtest\); the gid is 0\(root\), not the test user's group/);
    assert.match(failing(changed({ switch: ['uid=1000(aimtest) gid=1000(aimtest) groups=1000(aimtest),27(sudo)', 0] }))[0].detail, /setpriv ended with 0 and id printed: uid=1000\(aimtest\) gid=1000\(aimtest\) groups=1000\(aimtest\),27\(sudo\)/);
    assert.match(failing(changed({ switch: ['setpriv: setresuid failed: Operation not permitted', 1] }))[0].detail, /setpriv ended with 1 and id printed: setpriv: setresuid failed/);
    assert.match(failing(changed({ switch: ['uid=1000(aimtest) gid=1000(aimtest) groups=1001(other)', 0] }))[0].detail, /the groups are not the one group asked for/);
  });

  it('an install over the stand-in that SUCCEEDS, one that fails with another sentence, and one that names another user', () => {
    const found = failing(changed({ 'standin-install': ['Setting up aim (1.19.8) ...', 0], 'standin-remove': ['dpkg: error: something else', 100] }));
    assert.equal(found.length, 2);
    assert.match(found[0].detail, /standin-install SUCCEEDED over the running stand-in \(the package must not be touched while an AIM runs\); the output has no "aim: AIM, running as user aimtest, did not stop when asked\./);
    assert.match(found[1].detail, /^the output has no "aim: AIM, running as user aimtest/);
    const other = failing(changed({ 'standin-install': [refusalSentence('alice'), 100] }));
    assert.match(other[0].detail, /has no "aim: AIM, running as user aimtest/);
  });

  it('a refused install after which the stand-in is gone, was sent a signal, or the package is not installed, or the link is gone', () => {
    const base = (extra) => [`ALIVE ${PID}\nState:\tS (sleeping)\nSigPnd:\t0000000000000000\nShdPnd:\t0000000000000000\n${extra}`, 0];
    assert.match(failing(changed({ 'standin-install-state': [`DEAD ${PID}\nSTATE install ok installed|${VERSION}\nLINK /opt/AIM/aim`, 0] }))[0].detail, /the stand-in is gone \(317\): something ended it/);
    assert.match(failing(changed({ 'standin-install-state': [`ALIVE ${PID}\nState:\tT (stopped)\nSigPnd:\t0000000000000000\nShdPnd:\t0000000000000000\nSTATE install ok installed|${VERSION}\nLINK /opt/AIM/aim`, 0] }))[0].detail, /the stand-in's state is "T \(stopped\)"/);
    assert.match(failing(changed({ 'standin-remove-state': [`ALIVE ${PID}\nState:\tS (sleeping)\nSigPnd:\t0000000000008000\nShdPnd:\t0000000000000000\nSTATE install ok installed|${VERSION}\nLINK /opt/AIM/aim`, 0] }))[0].detail, /SigPnd: 0000000000008000: a signal is pending/);
    assert.match(failing(changed({ 'standin-install-state': base(`STATE deinstall ok config-files|${VERSION}\nLINK `) }))[0].detail, /the package's state is "deinstall ok config-files\|1\.19\.8", not installed at 1\.19\.8; \/usr\/bin\/aim resolves to ""/);
  });

  it('the case without the capability: scripts that did not refuse, a refusal that is not the sentence for the stand-in, and a command that still had the capability', () => {
    assert.match(failing(changed({ 'nocap-preinst': ['', 0] }))[0].detail, /nocap-preinst SUCCEEDED over the running stand-in \(the package must not be touched while an AIM runs\); the output has no "aim: cannot tell whether AIM is running \(process 317 /);
    assert.match(failing(changed({ 'nocap-prerm': [cannotTellSentence(999), 1] }))[0].detail, /the output has no "aim: cannot tell whether AIM is running \(process 317 /);
    assert.match(failing(changed({ 'nocap-caps': ['CapEff:\t00000000a80c25fb', 0] }))[0].detail, /the command still had CAP_SYS_PTRACE/);
    assert.deepEqual(failing(changed({ 'nocap-caps': null, 'nocap-preinst': null, 'nocap-prerm': null }), { ...OPTIONS, dropCapability: false }), []);
  });

  it('a stand-in that stays after TERM (a zombie that init does not collect), a clean install that does not restore the program, and a removal that leaves the folder or touches the data', () => {
    assert.match(failing(changed({ 'standin-end': [`STILL ${PID} State:\tZ (zombie)`, 0] }))[0].detail, /the stand-in is still there: 317 State:\tZ \(zombie\)/);
    assert.match(failing(changed({ 'clean-program': ['PROGRAM executable\nLINK /opt/AIM/aim\nSHA ' + 'b'.repeat(64), 0] }))[0].detail, /not the packaged program again after the clean install/);
    const left = failing(changed({ 'remove-left': [`PRESENT /opt/AIM\nGONE /usr/bin/aim\nGONE /usr/share/applications/aim.desktop\nDATA missing\nSTATE deinstall ok config-files`, 0] }));
    assert.equal(left.length, 2);
    assert.equal(left[0].detail, '/opt/AIM is still there');
    assert.match(left[1].text, /data folder made in the test user's home is untouched by the removal/);
    assert.match(left[1].detail, /the user's data folder holds "missing", not "precious 1\.19\.8": it was touched/);
    assert.match(failing(changed({ purge: ['E: Sub-process failed', 100] }))[0].detail, /purge ended with 100/);
    assert.match(failing(changed({ 'purge-left': [`GONE /opt/AIM\nDATA precious ${VERSION}\nSTATE install ok installed`, 0] }))[0].detail, /the package is still known after purge/);
  });

  it('a run that ended early says which step did not run, in each line that needed it, and that the script did not reach its end', () => {
    const map = goodSteps();
    for (const name of STEP_NAMES.slice(STEP_NAMES.indexOf('standin-install'))) map.delete(name);
    const found = installRequirementsFor(stepsOf(map), OPTIONS).filter((one) => !one.ok);
    assert.ok(found.length >= 5);
    assert.ok(found.every((one) => one.detail.includes('did not run') || one.detail.includes('before the last step') || one.detail.includes('ended before')), found.map((one) => one.detail).join('\n'));
    assert.ok(found.some((one) => one.text === 'the script ran to its end'));
    const cut = failing(changed({ install: ['half', undefined] }));
    assert.match(cut[0].detail, /the step install did not finish/);
  });
});

describe('the script and the module agree', () => {
  const runs = [...SCRIPT.matchAll(/^ {0,2}run ([a-z-]+) /gm)].map((m) => m[1]);

  it('has a `run <name>` for every step the module judges, in the same order', () => {
    assert.deepEqual(runs, STEP_NAMES);
  });

  it('prints the two marker lines and the final @@DONE the module reads', () => {
    assert.match(SCRIPT, /printf '\\n@@STEP %s\\n' "\$1"/);
    assert.match(SCRIPT, /printf '@@RC %s %s\\n' "\$1" "\$2"/);
    assert.match(SCRIPT, /printf '\\n@@DONE\\n'/);
  });

  it('asks for the one thing each sentence of the module says: the sentences are what the maintainer scripts print, and the cases without the capability are inside one `if`', () => {
    for (const file of ['aim-preinst.sh', 'aim-prerm.sh']) {
      const text = readFileSync(path.join(ROOT, 'apps', 'desktop', 'build', 'linux', file), 'utf8');
      assert.ok(text.includes("printf 'aim: AIM, running as %s, did not stop when asked. Close AIM, then run this command again; nothing was changed.\\n'"), file);
      assert.ok(text.includes('printf "aim: cannot tell whether AIM is running (process %s cannot be inspected from here): run this command again as the system\'s administrator; nothing was changed.\\n"'), file);
    }
    assert.equal(refusalSentence('aimtest'), "aim: AIM, running as user aimtest, did not stop when asked. Close AIM, then run this command again; nothing was changed.");
    assert.equal(cannotTellSentence(7), "aim: cannot tell whether AIM is running (process 7 cannot be inspected from here): run this command again as the system's administrator; nothing was changed.");
    const inside = SCRIPT.slice(SCRIPT.indexOf('if [ "$DROP_CAPABILITY" = yes ]'), SCRIPT.indexOf('run standin-end'));
    for (const name of NOCAP_STEPS) assert.ok(inside.includes(`run ${name} `), name);
    assert.deepEqual(STEP_NAMES.filter((name) => NOCAP_STEPS.includes(name)), NOCAP_STEPS);
  });

  it('bounds every apt-get with three retries, 30 second time-outs and a time-out of its own, and says so in one place', () => {
    assert.match(SCRIPT, /APT_OPTIONS=\(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Dpkg::Lock::Timeout=60 -y\)/);
    const apt = SCRIPT.split('\n').filter((line) => /^ {0,2}run .*apt-get/.test(line));
    assert.ok(apt.length >= 8);
    for (const line of apt) assert.match(line, /timeout \d+ apt-get "\$\{APT_OPTIONS\[@\]\}"/, line);
  });

  it('uses no workspace path and mounts nothing: the package and the control scripts are under /tmp/aim-deb', () => {
    assert.ok(!SCRIPT.includes('/w/') && !SCRIPT.includes('/workspace'));
    assert.match(SCRIPT, /^DEB=\/tmp\/aim-deb\/aim\.deb$/m);
  });
});

// ── The script, run on Linux with stand-ins for apt and dpkg ────────────────────────────────────────────────────────────────────────────

describe('the script, run with stand-ins for apt, dpkg and the account tools', { skip: NOT_LINUX }, () => {
  let work;
  beforeEach(() => {
    work = mkdtempSync(path.join(tmpdir(), 'aim-install-script-'));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  /** A stand-in program: a `#!/bin/bash` script with `body`. */
  const stub = (bin, name, body) => {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };

  /** The script with its fixed paths moved into `work`, and the stand-ins first on the path. */
  function prepare() {
    const bin = path.join(work, 'bin');
    mkdirSync(bin);
    const home = path.join(work, 'home');
    mkdirSync(home);
    const program = path.join(work, 'opt', 'aim');
    const real = path.join(work, 'real');
    mkdirSync(real);
    // The package's own two scripts, with the program's path moved into the scratch folder: dpkg-deb -e of the stand-in puts them where the script looks for them.
    for (const name of ['preinst', 'prerm']) {
      writeFileSync(path.join(real, name), readFileSync(path.join(ROOT, 'apps', 'desktop', 'build', 'linux', `aim-${name}.sh`), 'utf8').replaceAll('/opt/AIM/aim', program));
      chmodSync(path.join(real, name), 0o755);
    }
    const ctl = path.join(work, 'deb', 'ctl');
    stub(bin, 'apt-get', `case " $* " in\n  *" install --reinstall "*) ${ctl}/prerm upgrade 1.19.8 && ${ctl}/preinst upgrade 1.19.8 || exit 100 ;;\n  *" remove aim "*) ${ctl}/prerm remove || exit 100 ;;\nesac\necho "stub apt-get $*"`);
    stub(bin, 'apt-cache', ':');
    stub(bin, 'useradd', 'exit 0');
    stub(bin, 'chown', 'exit 0');
    stub(bin, 'getent', `echo "aimtest:x:1000:1000::${home}:/bin/sh"`);
    stub(bin, 'id', 'if [ "${2:-}" = aimtest ]; then echo 1000; else exec /usr/bin/id "$@"; fi');
    stub(bin, 'setpriv', 'while [ "${1#--}" != "$1" ]; do shift; done; exec "$@"');
    stub(bin, 'dpkg-query', 'echo "STATE install ok installed|1.19.8"');
    stub(bin, 'dpkg-deb', `if [ "$1" = -e ]; then mkdir -p "$3" && cp ${real}/preinst ${real}/prerm "$3"; fi`);
    const text = SCRIPT.replaceAll('/opt/AIM', path.join(work, 'opt')).replaceAll('/tmp/aim-deb', path.join(work, 'deb'));
    const script = path.join(work, 'script.sh');
    writeFileSync(script, text);
    mkdirSync(path.join(work, 'opt'), { recursive: true });
    mkdirSync(path.join(work, 'deb'), { recursive: true });
    return { bin, script };
  }

  const play = (drop) => {
    const { bin, script } = prepare();
    const done = spawnSync('/bin/bash', [script, VERSION, drop], { encoding: 'utf8', env: { PATH: `${bin}:/usr/sbin:/usr/bin:/sbin:/bin`, HOME: work }, timeout: 120_000 });
    return { done, steps: parseSteps(done.stdout) };
  };

  it('is valid bash', () => {
    const done = spawnSync('/bin/bash', ['-n', path.join(ROOT, 'scripts', 'deb-install-test.sh')], { encoding: 'utf8' });
    assert.deepEqual([done.status, done.stderr], [0, '']);
  });

  it('prints every step of the module with an exit code, the case without the capability only when asked, and ends with the marker', () => {
    const { done, steps } = play('yes');
    assert.equal(done.status, 0, `${done.stderr}\n${done.stdout.slice(-2000)}`);
    assert.deepEqual([...steps.keys()], STEP_NAMES);
    for (const [name, step] of steps) assert.equal(typeof step.rc, 'number', name);
    assert.match(done.stdout, /\n@@DONE\n$/);
    assert.equal(factOfStandin(steps), true, 'the stand-in is found as a process whose program is the installed one');
    assert.match(steps.get('zombie').out, /^ZOMBIE \d+ parent=\d+$/m, 'a zombie named aim is made');
    assert.match(steps.get('remove-left').out, /^DATA precious 1\.19\.8$/m, 'the data file holds the release, not a variable of /etc/os-release');
    // The package's own two scripts, run by this script against a real zombie and with nothing running: silent, exit 0.
    for (const name of ['idle-preinst', 'idle-prerm', 'zombie-preinst', 'zombie-prerm']) assert.deepEqual(steps.get(name), { out: '', rc: 0 }, name);
  });

  it('leaves the case without the capability out when told not to', () => {
    const { done, steps } = play('no');
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual([...steps.keys()], STEP_NAMES.filter((name) => !NOCAP_STEPS.includes(name)));
  });
});

/** The stand-in was found as a process of the program (a number follows STANDIN). */
const factOfStandin = (steps) => /^STANDIN \d+$/m.test(steps.get('standin').out);
