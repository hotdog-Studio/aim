// What the install test of `preflight:deb` finds out and how each requirement is judged (design 6.10, Task 231). scripts/deb-install-test.sh runs as root in a fresh debian:12 or ubuntu:24.04 container
// and prints every step between marker lines; this module reads that output (`parseSteps`) and says, for each requirement of the test, whether it holds and why not (`installRequirements`). Nothing here
// starts a program, so every requirement is tested on every machine over recorded outputs (scripts/deb-install.test.mjs); only the script itself needs a container.
//
// The sentences the package's two maintainer scripts print (apps/desktop/build/linux/aim-preinst.sh and aim-prerm.sh) are written once here, the way the scripts' own `printf` makes them; a test reads the
// scripts and pins both.

/** The names of the steps, in the order the script runs them (scripts/deb-install-test.sh has a `run <name>` for each; a test compares the two). */
export const STEP_NAMES = [
  'os', 'tools', 'apt-update', 'policy', 'install', 'state', 'program', 'ldd', 'sandbox', 'node', 'dangling', 'reinstall-idle', 'control-scripts', 'idle-preinst', 'idle-prerm', 'user', 'zombie',
  'zombie-preinst', 'zombie-prerm', 'zombie-end', 'standin', 'switch', 'standin-install', 'standin-install-state', 'standin-remove', 'standin-remove-state', 'nocap-caps', 'nocap-preinst', 'nocap-prerm',
  'standin-end', 'clean-install', 'clean-program', 'remove', 'remove-left', 'purge', 'purge-left',
];

/** The steps only the case without the capability runs. */
export const NOCAP_STEPS = ['nocap-caps', 'nocap-preinst', 'nocap-prerm'];

/** The user the stand-in runs as, and the program it stands in for. */
export const TEST_USER = 'aimtest';

/** The sentence of a refusal when a running AIM of `user` did not stop when asked (apps/desktop/build/linux/aim-preinst.sh, `aim_refuse`). */
export const refusalSentence = (user) => `aim: AIM, running as user ${user}, did not stop when asked. Close AIM, then run this command again; nothing was changed.`;

/** The sentence when a process that may be AIM cannot be inspected (`aim_cannot_tell`). */
export const cannotTellSentence = (pid) => `aim: cannot tell whether AIM is running (process ${pid} cannot be inspected from here): run this command again as the system's administrator; nothing was changed.`;

/** The capability that lets a root read another user's `/proc/<pid>/exe` and `environ`: CAP_SYS_PTRACE is number 19. */
const CAP_SYS_PTRACE_BIT = 19n;

const MARK_STEP = '@@STEP ';
const MARK_RC = '@@RC ';

/**
 * The steps of the script's output: `Map` from a step's name to `{ out, rc }`, `out` the text it printed (the lines between its markers, without the blank line before the next marker) and `rc` its
 * exit code, or undefined when the output ended before the step's end marker. A name that appears twice keeps the last.
 */
export function parseSteps(output) {
  const steps = new Map();
  let current;
  let lines = [];
  for (const line of output.split('\n')) {
    const [name, code] = line.startsWith(MARK_RC) ? line.slice(MARK_RC.length).trim().split(' ') : [];
    if (line.startsWith(MARK_STEP)) {
      if (current !== undefined) steps.set(current, { out: lines.join('\n').trim(), rc: undefined });
      current = line.slice(MARK_STEP.length).trim();
      lines = [];
    } else if (name !== undefined && name === current) {
      steps.set(name, { out: lines.join('\n').trim(), rc: Number(code) });
      current = undefined;
    } else if (current !== undefined) {
      lines.push(line);
    }
  }
  if (current !== undefined) steps.set(current, { out: lines.join('\n').trim(), rc: undefined });
  return steps;
}

/** `{ text, ok, detail }`. */
const result = (text, problems) => ({ text, ok: problems.length === 0, detail: problems.join('; ') });

/** The lines of a step's output that start with `prefix`, without it. */
const factsOf = (step, prefix) => (step?.out ?? '').split('\n').filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));

/** The first fact of a step with `prefix`, or undefined. */
const factOf = (step, prefix) => factsOf(step, prefix)[0];

/** The last few lines of a step's output, for a sentence about what went wrong. */
const tail = (step, count = 6) => (step?.out ?? '').split('\n').slice(-count).join(' | ');

/** The problem of a step that did not run or did not finish, or undefined. */
function unfinished(steps, name) {
  const step = steps.get(name);
  if (step === undefined) return `the step ${name} did not run (the script ended before it)`;
  return step.rc === undefined ? `the step ${name} did not finish (the container's time ran out or the script was cut off)` : undefined;
}

/** The problems of steps that must have ended with exit code 0, with what they printed at the end. */
function mustSucceed(steps, name) {
  const missing = unfinished(steps, name);
  if (missing !== undefined) return [missing];
  const step = steps.get(name);
  return step.rc === 0 ? [] : [`${name} ended with ${step.rc}: ${tail(step)}`];
}

/** The problems of a step that must have failed and printed `sentence`. */
function mustRefuse(steps, name, sentence) {
  const missing = unfinished(steps, name);
  if (missing !== undefined) return [missing];
  const step = steps.get(name);
  const problems = [];
  if (step.rc === 0) problems.push(`${name} SUCCEEDED over the running stand-in (the package must not be touched while an AIM runs)`);
  if (!step.out.includes(sentence)) problems.push(`the output has no "${sentence}": ${tail(step)}`);
  return problems;
}

/** The problems of a step of the package's own scripts run by hand: it must have ended 0 and printed nothing. */
function mustBeSilent(steps, name) {
  const missing = unfinished(steps, name);
  if (missing !== undefined) return [missing];
  const step = steps.get(name);
  return [...(step.rc === 0 ? [] : [`${name} ended with ${step.rc}`]), ...(step.out === '' ? [] : [`${name} printed: ${tail(step)}`])];
}

const TOOL_PACKAGES = ['setsid', 'timeout', 'setpriv', 'env', 'perl'];

/** The requirement about the container itself: the system asked for, root, and the one added capability. */
function containerRequirements(steps, { osPattern, distro }) {
  const os = steps.get('os');
  const missing = unfinished(steps, 'os');
  const problems = missing === undefined ? [] : [missing];
  if (missing === undefined) {
    const name = factOf(os, 'OS ') ?? '';
    if (!osPattern.test(name)) problems.push(`the container says it is "${name}", not ${distro}`);
    if (factOf(os, 'UID ') !== '0') problems.push(`the user is ${factOf(os, 'UID ')}, not root`);
    const caps = factOf(os, 'CapEff:')?.trim();
    if (caps === undefined || ((BigInt(`0x${caps}`) >> CAP_SYS_PTRACE_BIT) & 1n) !== 1n) problems.push(`CapEff ${caps} has no CAP_SYS_PTRACE: the capability was not added`);
  }
  return [result(`a fresh ${distro} container, root, with CAP_SYS_PTRACE (the one capability added)`, problems)];
}

/** The five programs part a's scripts run: each is in its essential package. */
function toolsRequirement(steps) {
  const missing = unfinished(steps, 'tools');
  if (missing !== undefined) return result('the five programs of the maintainer scripts are here (setsid, timeout, setpriv, env, perl)', [missing]);
  const step = steps.get('tools');
  const found = new Set(factsOf(step, 'TOOL ').map((line) => line.split(' ')[0]));
  const problems = factsOf(step, 'MISSING ').map((line) => `${line.split(' ')[0]} is missing: it is in the Debian package ${line.split(' ')[1]}, which is essential`);
  for (const name of TOOL_PACKAGES) if (!found.has(name) && !problems.some((p) => p.startsWith(`${name} `))) problems.push(`${name} was not reported`);
  problems.push(...factsOf(step, 'ABSOLUTE ').filter((line) => line.endsWith(' missing')).map((line) => `${line.split(' ')[0]} is missing: part a's scripts run it by that path`));
  return result('the five programs of the maintainer scripts are here (setsid, timeout, setpriv, env, perl; the last two by their absolute paths)', problems);
}

/** What `apt-cache policy aim` shows, as a phrase. */
const policyShown = (step) => (step === undefined || step.out === '' ? 'nothing: no package of that name' : step.out.replaceAll('\n', ' / '));

/** The requirement that the distribution has no package of its own named aim. */
function policyRequirement(steps) {
  const missing = unfinished(steps, 'policy');
  const step = steps.get('policy');
  const candidate = (step?.out ?? '').split('\n').map((line) => line.trim()).find((line) => line.startsWith('Candidate:'));
  const problems = [];
  if (missing !== undefined) problems.push(missing);
  else if (candidate !== undefined && candidate !== 'Candidate: (none)') problems.push(`the distribution offers a package named aim (${candidate}): the install test would not be about this package; apt-cache policy shows: ${policyShown(step)}`);
  return result(`the distribution offers no package of its own named aim (apt-cache policy aim shows: ${policyShown(step)})`, problems);
}

/** The install, the state and the program after it. */
function installRequirements(steps, { version }) {
  const state = factOf(steps.get('state'), 'STATE ');
  const program = steps.get('program');
  const stateProblems = unfinished(steps, 'state') ?? (state === `install ok installed|${version}` ? undefined : `the state is "${state}", not "install ok installed" at ${version}`);
  const programProblems = [];
  if (unfinished(steps, 'program') !== undefined) programProblems.push(unfinished(steps, 'program'));
  else {
    if (factOf(program, 'PROGRAM ') !== 'executable') programProblems.push('/opt/AIM/aim is not an executable file');
    if (factOf(program, 'LINK ') !== '/opt/AIM/aim') programProblems.push(`/usr/bin/aim resolves to "${factOf(program, 'LINK ')}"`);
  }
  return [
    result('apt-get update ends 0 (three retries, 30 s time-outs, a time-out of its own)', mustSucceed(steps, 'apt-update')),
    policyRequirement(steps),
    result('apt-get install --no-install-recommends of the file succeeds (Depends alone is enough)', mustSucceed(steps, 'install')),
    result(`the package is installed, at version ${version}`, stateProblems === undefined ? [] : [stateProblems]),
    result('/opt/AIM/aim is an executable file and /usr/bin/aim resolves to it', programProblems),
  ];
}

/** The libraries of every ELF file at the top of the install folder: none "not found". */
function lddRequirement(steps) {
  const missing = unfinished(steps, 'ldd');
  if (missing !== undefined) return result('ldd of every ELF file at the top of /opt/AIM finds every library', [missing]);
  const step = steps.get('ldd');
  const problems = [];
  let file = '';
  for (const line of step.out.split('\n')) {
    if (line.startsWith('ELF ')) file = line.slice(4);
    else if (line.includes('not found')) problems.push(`${file}: ${line.trim()}`);
  }
  const count = Number(factOf(step, 'ELF-COUNT ') ?? 0);
  const enough = count >= 2;
  if (!enough) problems.push(`only ${count} ELF file(s) were looked at (the program and the sandbox helper are two)`);
  return result(`ldd of every ELF file at the top of /opt/AIM (${count} of them) finds every library`, problems);
}

/** Chromium's sandbox helper: the mode the packager's own rule gives in this container. */
function sandboxRequirement(steps) {
  const missing = unfinished(steps, 'sandbox');
  if (missing !== undefined) return result("chrome-sandbox has the mode the packager's rule gives in this container", [missing]);
  const step = steps.get('sandbox');
  const [kind, wanted] = (factOf(step, 'RULE ') ?? 'unknown none').split(' ');
  const [mode, owner] = (factOf(step, 'MODE ') ?? 'none none').split(' ');
  const problems = [];
  if (mode !== wanted) problems.push(`the mode is ${mode}, the rule gives ${wanted}`);
  if (owner !== 'root:root') problems.push(`the owner is ${owner}`);
  const why = kind === 'set-uid' ? 'user namespaces are not usable here (the rule\'s own test failed), so set-uid' : 'user namespaces are usable here (the rule\'s own test passed), so not set-uid';
  return result(`chrome-sandbox is owned by root:root with the mode the packager's rule gives in this container: ${wanted}, because ${why}`, problems);
}

/** The bundled Node answers its version; no link leads nowhere but the build folder's own. */
function nodeAndLinkRequirements(steps, { nodeVersion, buildDangling }) {
  const node = steps.get('node');
  const nodeProblems = unfinished(steps, 'node') ?? (node.rc === 0 && node.out === `v${nodeVersion}` ? undefined : `node --version printed "${node.out}" (exit ${node.rc}), expected v${nodeVersion}`);
  const dangling = steps.get('dangling');
  const found = (dangling?.out ?? '').split('\n').filter((line) => line.startsWith('/opt/AIM/')).map((line) => line.slice('/opt/AIM/'.length));
  const stray = found.filter((name) => !buildDangling.has(name)).map((name) => `/opt/AIM/${name} leads nowhere`);
  const danglingProblems = unfinished(steps, 'dangling') === undefined ? stray : [unfinished(steps, 'dangling')];
  return [
    result(`the bundled Node answers v${nodeVersion}`, nodeProblems === undefined ? [] : [nodeProblems]),
    result(`no link in /opt/AIM leads nowhere, but the ${buildDangling.size} the build folder already had`, danglingProblems),
  ];
}

/** Install again with nothing running, and the two scripts by hand: silent. */
function idleRequirements(steps) {
  const silent = [...mustBeSilent(steps, 'idle-preinst'), ...mustBeSilent(steps, 'idle-prerm')];
  const again = mustSucceed(steps, 'reinstall-idle');
  const refused = steps.get('reinstall-idle')?.out.includes('aim: ') ? ['the second install printed a line of the AIM scripts: "aim: ..."'] : [];
  return [
    result('an install of the same package again, with nothing running, succeeds', [...again, ...refused]),
    result('the two AIM scripts (preinst upgrade, prerm remove), run by hand with nothing running, print nothing and end 0', silent),
  ];
}

/** The zombie case: a process named aim that its parent has not collected is read as gone by both scripts. */
function zombieRequirements(steps) {
  const made = steps.get('zombie');
  const missing = unfinished(steps, 'zombie');
  const pid = factOf(made, 'ZOMBIE ')?.split(' ')[0];
  const problems = [];
  if (missing !== undefined) problems.push(missing);
  else if (pid === undefined || pid === 'none') problems.push('no zombie could be made (a parent that does not collect its child)');
  problems.push(...mustBeSilent(steps, 'zombie-preinst'), ...mustBeSilent(steps, 'zombie-prerm'));
  const after = factOf(steps.get('zombie-end'), 'ZOMBIE-NOW ')?.trim().split(' ').at(-1);
  return [
    result(`a zombie named aim (pid ${pid ?? 'none'}, its parent does not collect it) is read as gone by both scripts: they print nothing and end 0`, problems),
    result('the zombie is collected once its parent has ended (Docker\'s own init is process 1)', unfinished(steps, 'zombie-end') === undefined && after === 'none' ? [] : [unfinished(steps, 'zombie-end') ?? `a zombie (${after}) is still there: nothing collected it`]),
  ];
}

/** What a refused install or removal leaves: the package at its version, /usr/bin/aim leading to the program, the stand-in alive and no signal pending for it. */
function leftAlone(steps, name, { version }) {
  const missing = unfinished(steps, name);
  if (missing !== undefined) return [missing];
  const step = steps.get(name);
  const problems = [];
  const alive = factOf(step, 'ALIVE ');
  if (alive === undefined) problems.push(`the stand-in is gone (${factOf(step, 'DEAD ') ?? 'not reported'}): something ended it`);
  const stateLine = factOf(step, 'State:')?.trim() ?? '';
  if (alive !== undefined && !/^[SRD] /.test(stateLine)) problems.push(`the stand-in's state is "${stateLine}"`);
  for (const key of ['SigPnd:', 'ShdPnd:']) if (alive !== undefined && !/^0+$/.test(factOf(step, key)?.trim() ?? 'x')) problems.push(`${key} ${factOf(step, key)?.trim()}: a signal is pending for the stand-in`);
  const state = factOf(step, 'STATE ');
  if (state !== `install ok installed|${version}`) problems.push(`the package's state is "${state}", not installed at ${version}`);
  if (factOf(step, 'LINK ') !== '/opt/AIM/aim') problems.push(`/usr/bin/aim resolves to "${factOf(step, 'LINK ') ?? ''}"`);
  return problems;
}

/** The problems of the switch of identity: `id` run after `setpriv --reuid --regid --groups` says the test user's uid, a gid that is not root's and no other group. */
function switchProblems(steps, uid) {
  const missing = unfinished(steps, 'switch');
  if (missing !== undefined) return [missing];
  const step = steps.get('switch');
  const found = /^uid=(\d+)\(([^\s()]+)\) gid=(\d+)\(([^\s()]+)\) groups=(\d+)\(([^\s()]+)\)$/.exec(step.out);
  if (step.rc !== 0 || found === null) return [`setpriv ended with ${step.rc} and id printed: ${tail(step)}`];
  const [, id, name, gid, group, groups] = found;
  const problems = [];
  if (id !== uid || name !== TEST_USER) problems.push(`the uid is ${id}(${name}), the test user's is ${uid}(${TEST_USER})`);
  if (gid === '0' || group !== TEST_USER) problems.push(`the gid is ${gid}(${group}), not the test user's group`);
  if (groups !== gid) problems.push(`the groups are not the one group asked for: ${step.out}`);
  return problems;
}

/** The running stand-in: its user and id, then the refused install and the refused removal, each with what was left. */
function standinRequirements(steps, { version }) {
  const user = steps.get('user');
  const standin = steps.get('standin');
  const uid = factOf(user, 'USER ')?.split(' ')[1];
  const pid = factOf(standin, 'STANDIN ');
  const startProblems = [];
  if (unfinished(steps, 'user') !== undefined) startProblems.push(unfinished(steps, 'user'));
  else if (user.rc !== 0) startProblems.push(`the test user could not be made: ${tail(user)}`);
  if (unfinished(steps, 'standin') !== undefined) startProblems.push(unfinished(steps, 'standin'));
  else if (pid === undefined || pid === 'none') startProblems.push('the stand-in did not start as a process of the program');
  else if (!(factOf(standin, 'Uid:') ?? '').trim().startsWith(`${uid}\t`)) startProblems.push(`the stand-in's Uid line is "${factOf(standin, 'Uid:')?.trim()}", not ${uid} (the test user)`);
  const sentence = refusalSentence(TEST_USER);
  return [
    result(`the stand-in (a copy of sleep at /opt/AIM/aim, pid ${pid ?? 'none'}) runs as the unprivileged user ${TEST_USER}`, startProblems),
    result(`setpriv, with the options the maintainer scripts use (numeric ids, an explicit group list, an empty environment), really changes root into ${TEST_USER}: id says its uid, gid and only group`, switchProblems(steps, uid)),
    result(`an install over the running stand-in FAILS, and the output holds: ${sentence}`, mustRefuse(steps, 'standin-install', sentence)),
    result('after the refused install the package is still installed at its version, /usr/bin/aim still resolves, the stand-in is alive and no signal is pending for it', leftAlone(steps, 'standin-install-state', { version })),
    result(`a removal over the running stand-in FAILS, and the output holds: ${sentence}`, mustRefuse(steps, 'standin-remove', sentence)),
    result('after the refused removal the package is still installed at its version, /usr/bin/aim still resolves, the stand-in is alive and no signal is pending for it', leftAlone(steps, 'standin-remove-state', { version })),
  ];
}

/** The case without CAP_SYS_PTRACE (one container only): the scripts refuse and say that they cannot tell. */
function nocapRequirement(steps) {
  const pid = factOf(steps.get('standin'), 'STANDIN ');
  const problems = [];
  const caps = factOf(steps.get('nocap-caps'), 'CapEff:')?.trim();
  if (unfinished(steps, 'nocap-caps') !== undefined) problems.push(unfinished(steps, 'nocap-caps'));
  else if (caps === undefined || ((BigInt(`0x${caps}`) >> CAP_SYS_PTRACE_BIT) & 1n) === 1n) problems.push(`the command still had CAP_SYS_PTRACE (CapEff ${caps}): setpriv did not drop it, so the case shows nothing`);
  for (const name of ['nocap-preinst', 'nocap-prerm']) problems.push(...mustRefuse(steps, name, cannotTellSentence(pid)));
  return result(`without CAP_SYS_PTRACE (dropped from one command's set by setpriv, root as before) both scripts REFUSE: ${cannotTellSentence(pid ?? 'N')}`, problems);
}

/** The stand-in ended by the test, then a clean install, a removal and a purge. */
function endRequirements(steps, { version }) {
  const end = steps.get('standin-end');
  const endProblems = unfinished(steps, 'standin-end') ?? (factOf(end, 'GONE ') === undefined ? `the stand-in is still there: ${factOf(end, 'STILL ') ?? 'not reported'} (ended by the test, it must be collected by init, not left a zombie)` : undefined);
  const before = factOf(steps.get('program'), 'SHA ');
  const cleanProgram = steps.get('clean-program');
  const cleanProblems = mustSucceed(steps, 'clean-install');
  if (unfinished(steps, 'clean-program') !== undefined) cleanProblems.push(unfinished(steps, 'clean-program'));
  else {
    if (factOf(cleanProgram, 'SHA ') !== before) cleanProblems.push('/opt/AIM/aim is not the packaged program again after the clean install (its SHA-256 differs from the first install\'s)');
    if (factOf(cleanProgram, 'LINK ') !== '/opt/AIM/aim') cleanProblems.push(`/usr/bin/aim resolves to "${factOf(cleanProgram, 'LINK ')}"`);
  }
  const data = `precious ${version}`;
  const left = (name) => {
    const step = steps.get(name);
    if (unfinished(steps, name) !== undefined) return [unfinished(steps, name)];
    const problems = factsOf(step, 'PRESENT ').map((path) => `${path} is still there`);
    if (factOf(step, 'DATA ') !== data) problems.push(`the user's data folder holds "${factOf(step, 'DATA ')}", not "${data}": it was touched`);
    return problems;
  };
  const stateAfterPurge = factsOf(steps.get('purge-left'), 'STATE ').join(' ');
  const purgeText = steps.get('purge-left')?.out ?? '';
  const purged = /not-installed|no packages found/.test(purgeText) || stateAfterPurge === '';
  return [
    result('the stand-in, ended by the test (TERM), is gone from /proc: collected by init, not left a zombie', endProblems === undefined ? [] : [endProblems]),
    result('installing again, cleanly, succeeds and /opt/AIM/aim is the packaged program again (same SHA-256 as the first install)', cleanProblems),
    result('apt-get remove succeeds; /opt/AIM, /usr/bin/aim and the menu entry are gone', [...mustSucceed(steps, 'remove'), ...left('remove-left').filter((p) => !p.includes('data folder'))]),
    result("a data folder made in the test user's home is untouched by the removal", left('remove-left').filter((p) => p.includes('data folder') || p.startsWith('the step'))),
    result('apt-get purge succeeds and leaves the data folder too (and the package is not installed)', [...mustSucceed(steps, 'purge'), ...left('purge-left').filter((p) => p.includes('data folder')), ...(purged ? [] : [`the package is still known after purge: ${purgeText}`])]),
  ];
}

/**
 * The requirements of one container's run. `steps` is `parseSteps` of the script's output; `distro` the image's name, `osPattern` what its `/etc/os-release` must say, `version` the package's version,
 * `nodeVersion` what the bundled Node must answer, `buildDangling` the Set of links of the build folder that lead nowhere (paths below the install folder) and `dropCapability` whether the case without
 * CAP_SYS_PTRACE was run.
 */
export function installRequirementsFor(steps, { distro, osPattern, version, nodeVersion, buildDangling, dropCapability }) {
  return [
    ...containerRequirements(steps, { osPattern, distro }),
    toolsRequirement(steps),
    ...installRequirements(steps, { version }),
    lddRequirement(steps),
    sandboxRequirement(steps),
    ...nodeAndLinkRequirements(steps, { nodeVersion, buildDangling }),
    ...idleRequirements(steps),
    ...zombieRequirements(steps),
    ...standinRequirements(steps, { version }),
    ...(dropCapability ? [nocapRequirement(steps)] : []),
    ...endRequirements(steps, { version }),
    result('the script ran to its end', steps.has('purge-left') && steps.get('purge-left').rc !== undefined ? [] : ['the output ends before the last step']),
  ];
}
