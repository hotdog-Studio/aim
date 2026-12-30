// The steps of the app smoke that differ by system (scripts/app-steps.mjs): which process is the shell and the supervisor, what is killed, what is a server, what is read of a process, and what ends a run.
// Pure: processes are records. The whole run on each system is in scripts/preflight-app.test.mjs and scripts/preflight-app-linux.test.mjs.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stepsOf } from './app-steps.mjs';

const WIN = stepsOf('win32');
const LIN = stepsOf('linux');

const TEMP = '/tmp/José Müller/tmp';
const APP = `${TEMP}/appimage_extracted_f9d71d0a049950dd0d0a4ea20c6cb670`;
const NODE = `${APP}/resources/aim/node/bin/node`;
const RUNTIME = { pid: 10, ppid: 1, name: 'AIM-1.20.0-linu', exe: '/w/dist/desktop-smoke/José Müller app/AIM.AppImage' };
const SHELL = { pid: 11, ppid: 10, name: 'aim', exe: `${APP}/aim` };
const TREE = [
  RUNTIME, SHELL,
  { pid: 12, ppid: 11, name: 'aim', exe: `${APP}/aim` },
  { pid: 13, ppid: 11, name: 'MainThread', exe: NODE },
  { pid: 14, ppid: 13, name: 'next-server (v1', exe: NODE },
  { pid: 15, ppid: 14, name: 'ffmpeg', exe: `${APP}/resources/aim/tools/linux-x64/ffmpeg/bin/ffmpeg` },
];

describe('the Linux steps find the app by the real path of its programs, never by their names', () => {
  it('takes the runtime\'s child that runs aim for the shell, and the shell\'s child that runs the app\'s Node for the supervisor', () => {
    assert.equal(LIN.shellIn(RUNTIME, TREE), SHELL);
    assert.equal(LIN.supervisorOf({ node: NODE }, RUNTIME, TREE)?.pid, 13);
    assert.equal(LIN.killTarget(RUNTIME, TREE), 11, 'the shell is killed, never the runtime');
  });

  it('finds none before the runtime has started the shell, and no supervisor while the run does not know its Node', () => {
    assert.equal(LIN.shellIn(RUNTIME, [RUNTIME]), undefined);
    assert.equal(LIN.killTarget(RUNTIME, [RUNTIME]), undefined);
    assert.equal(LIN.supervisorOf({ node: NODE }, RUNTIME, [RUNTIME]), undefined);
    assert.equal(LIN.supervisorOf({ node: undefined }, RUNTIME, TREE), undefined, 'a process with no known program is not the Node of an app whose Node is not known');
  });

  it('calls a server a process that runs the app\'s Node, and the servers of a tree what runs from the app\'s resources', () => {
    assert.deepEqual(TREE.filter((p) => LIN.isServerNode(p, NODE)).map((p) => p.pid), [13, 14]);
    assert.equal(LIN.isServerNode({ name: 'node' }, undefined), false);
    assert.deepEqual(LIN.serversOf(TREE).map((p) => p.pid), [13, 14, 15]);
  });

  it('reads what a process runs from its program\'s path (an unreadable one is empty), and holds the runtime to the file the run started', () => {
    assert.deepEqual([...LIN.nodeSeen([RUNTIME, { pid: 3, ppid: 1, name: 'x' }], { processes: [] })], [[10, RUNTIME.exe], [3, '']]);
    assert.deepEqual(LIN.runtime({ pid: 10 }, { exe: RUNTIME.exe }), { pid: 10, file: RUNTIME.exe });
  });

  it('learns the app\'s folder from the shell\'s own program, and its Node and tools follow; a folder the runtime made in the run\'s temp folder is no problem', async () => {
    const run = { appDir: undefined, temp: TEMP, expect: { version: '1' } };
    assert.deepEqual(await LIN.learn(run, RUNTIME, () => Promise.resolve([RUNTIME]), 'x64'), []);
    assert.equal(LIN.knowsApp(run), false);
    assert.deepEqual(await LIN.learn(run, RUNTIME, () => Promise.resolve(TREE), 'x64'), []);
    assert.equal(LIN.knowsApp(run), true);
    assert.equal(run.appDir, APP);
    assert.equal(run.node, NODE);
    assert.equal(run.toolsDir, `${APP}/resources/aim/tools/linux-x64`);
    assert.deepEqual(run.expect, { version: '1', appDir: APP, toolsDir: run.toolsDir });
  });

  it('learns the folder again for a start whose shell runs from another one (the runtime extracts a new folder for each launch)', async () => {
    const run = { appDir: undefined, temp: TEMP, expect: { version: '1' } };
    await LIN.learn(run, RUNTIME, () => Promise.resolve(TREE), 'x64');
    const other = `${TEMP}/appimage_extracted_00ff`;
    const again = TREE.map((p) => ({ ...p, exe: p.exe.replace(APP, other) })).map((p) => (p.pid === 10 ? RUNTIME : p));
    assert.deepEqual(await LIN.learn(run, RUNTIME, () => Promise.resolve(again), 'x64'), []);
    assert.equal(run.appDir, other);
    assert.equal(run.node, `${other}/resources/aim/node/bin/node`);
    assert.equal(run.expect.appDir, other);
    assert.equal(run.expect.toolsDir, `${other}/resources/aim/tools/linux-x64`);
  });

  it('says so when the shell runs from a folder that is not one the runtime made in the run\'s own temp folder, and still learns it, so that the sentences after name it', async () => {
    const run = { appDir: undefined, temp: TEMP, expect: {} };
    const elsewhere = TREE.map((p) => (p.pid === 11 ? { ...p, exe: '/opt/AIM/aim' } : p));
    const problems = await LIN.learn(run, RUNTIME, () => Promise.resolve(elsewhere), 'x64');
    assert.equal(problems.length, 1);
    assert.match(problems[0], /the folder the app runs from: expected a folder named appimage_extracted_<hex> directly inside the run's own temp folder \/tmp\/José Müller\/tmp, observed \/opt\/AIM/);
    assert.equal(run.appDir, '/opt/AIM');
  });

  it('makes the fixture cards first, and fails with the command\'s own words when they were not made; a run that only starts once makes none', async () => {
    const said = [];
    const asked = [];
    const d = { log: (line) => said.push(line), makeCards: () => { asked.push('cards'); return Promise.resolve({ code: 0, text: 'Built: basic' }); } };
    const demand = (step, problems) => { if (problems.length > 0) throw new Error(`${step}: ${problems.join('; ')}`); };
    await LIN.build({ d, demand, mode: { firstStartOnly: true } });
    assert.deepEqual(asked, []);
    await LIN.build({ d, demand, mode: { firstStartOnly: false } });
    assert.deepEqual(asked, ['cards']);
    assert.equal(said.length, 2);
    d.makeCards = () => Promise.resolve({ code: 2, text: 'no perl\n' });
    await assert.rejects(LIN.build({ d, demand, mode: { firstStartOnly: false } }), /^Error: the fixture cards: making the fixture cards \(node scripts\/make-fixture-cards\.mjs\): expected exit 0, observed exit 2; its last output lines: \["no perl"\]$/);
  });

  it('says what is left of a killed tree by name of program, the runtime among the things that must be gone, and nothing when nothing is', () => {
    assert.equal(LIN.treeLeft({ left: [], tree: TREE, killGoneMs: 30_000 }), undefined);
    assert.match(LIN.treeLeft({ left: [TREE[3]], tree: TREE, killGoneMs: 30_000 }), /^kill run: process 13 \(.*\/node\/bin\/node\) of the app is still running 30 s after the shell was killed: expected every process of the app gone, the AppImage runtime included$/);
  });

  it('takes for the killed shell\'s own Chromium children what of a killed tree runs the shell\'s own program, and never the shell, the runtime, a server or a tool', () => {
    assert.deepEqual(LIN.chromiumOrphans({ left: TREE, tree: TREE, shellPid: 11 }).map((p) => p.pid), [12]);
    assert.deepEqual(LIN.chromiumOrphans({ left: [TREE[3], TREE[5]], tree: TREE, shellPid: 11 }), []);
    assert.deepEqual(LIN.chromiumOrphans({ left: TREE, tree: TREE.filter((p) => p.pid !== 11), shellPid: 11 }), [], 'a shell the tree does not hold names no program');
  });

  it('takes for the server\'s own Node processes what of a killed tree runs the run\'s Node, and never the shell, a Chromium child, the runtime or a tool, nor anything while the run does not know its Node', () => {
    assert.deepEqual(LIN.serverNodes({ left: TREE, node: NODE }).map((p) => p.pid), [13, 14]);
    assert.deepEqual(LIN.serverNodes({ left: [RUNTIME, SHELL, TREE[2], TREE[5]], node: NODE }), []);
    assert.deepEqual(LIN.serverNodes({ left: TREE, node: undefined }), []);
  });
});

describe('the launch made while AIM stops, by system', () => {
  const STEP = 'relaunch during a quit';
  const demand = (step, problems) => { if (problems.length > 0) throw new Error(`${step}:\n  - ${problems.join('\n  - ')}`); };
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const VARIABLES = { APPIMAGE: RUNTIME.exe, APPDIR: APP, ARGV0: 'AIM.AppImage', OWD: '/w/dist/desktop-smoke' };
  /** The world's two seams: what the shell's environment holds (or why it cannot be read), and what a launch of each kind is told. */
  const worldOf = (environment) => {
    const calls = [];
    return {
      calls,
      d: {
        runtimeVariables: (pid) => { calls.push(`variables ${pid}`); return environment instanceof Error ? Promise.reject(environment) : Promise.resolve(environment); },
        launch: (run, args, limitMs) => { calls.push(`launch ${args.length} ${limitMs}`); return Promise.resolve({ code: 0 }); },
        launchUnpacked: (run, unpacked, limitMs) => { calls.push(`unpacked ${unpacked.program} ${limitMs}`); return Promise.resolve({ code: 0 }); },
      },
    };
  };
  const readOn = (environment, over = {}) => {
    const { d, calls } = worldOf(environment);
    return { calls, read: LIN.whileStopping.read({ d, run: { appDir: APP }, proc: RUNTIME, tree: TREE, step: STEP, check, demand, ...over }) };
  };

  it('Linux: reads the four variables of the shell\'s environment, and the program is AppRun in the folder the shell runs from', async () => {
    const { calls, read } = readOn({ ...VARIABLES });
    const unpacked = await read;
    assert.deepEqual(calls, ['variables 11']);
    assert.deepEqual(unpacked, { program: `${APP}/AppRun`, variables: VARIABLES });
  });

  it('Linux: takes the program from APPDIR without its trailing slashes, and accepts that folder as the one the start learned', async () => {
    const unpacked = await readOn({ ...VARIABLES, APPDIR: `${APP}//` }).read;
    assert.equal(unpacked.program, `${APP}/AppRun`);
  });

  it('Linux: fails, naming the variable, when APPIMAGE or APPDIR is missing', async () => {
    const { APPIMAGE, ...noImage } = VARIABLES;
    const { APPDIR, ...noDir } = VARIABLES;
    assert.ok(APPIMAGE && APPDIR);
    await assert.rejects(readOn(noImage).read, /^Error: relaunch during a quit:\n {2}- expected the environment of the shell \(pid 11\) to hold APPIMAGE, which the AppImage runtime sets, observed none$/);
    await assert.rejects(readOn(noDir).read, /^Error: relaunch during a quit:\n {2}- expected the environment of the shell \(pid 11\) to hold APPDIR, which the AppImage runtime sets, observed none$/);
    await assert.rejects(readOn({}).read, /to hold APPIMAGE.*\n {2}- expected .* to hold APPDIR/);
  });

  it('Linux: fails, naming both folders, when APPDIR is not the folder the start learned', async () => {
    await assert.rejects(readOn({ ...VARIABLES, APPDIR: '/tmp/other' }).read, new RegExp(`^Error: relaunch during a quit:\\n {2}- expected APPDIR in the environment of the shell \\(pid 11\\) to be the folder the app runs from, ${APP}, observed /tmp/other$`));
  });

  it('Linux: fails, saying what the system said, when the environment cannot be read', async () => {
    await assert.rejects(readOn(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })).read, /^Error: relaunch during a quit:\n {2}- expected to read the AppImage runtime's variables from the environment of the shell \(pid 11\), observed EACCES$/);
  });

  it('Linux: ends the read of an unreadable environment itself, whatever its demand does', async () => {
    const said = [];
    const quiet = (step, problems) => said.push(...problems);
    const unreadable = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    assert.equal(await readOn(unreadable, { demand: quiet }).read, undefined);
    assert.deepEqual(said, ["expected to read the AppImage runtime's variables from the environment of the shell (pid 11), observed EACCES"]);
  });

  it('Linux: fails when the shell is not among the processes of the app', async () => {
    await assert.rejects(readOn({ ...VARIABLES }, { tree: [RUNTIME] }).read, /^Error: relaunch during a quit: expected the shell \(the runtime's child that runs the program aim\) among the app's processes, observed /);
  });

  it('Linux: launches the unpacked app for every try, with the limit it is given, and names it in its words', async () => {
    const { d, calls } = worldOf(VARIABLES);
    const unpacked = { program: `${APP}/AppRun`, variables: VARIABLES };
    await LIN.whileStopping.launch({ d, run: {}, unpacked, limitMs: 20_000 });
    assert.deepEqual(calls, [`unpacked ${APP}/AppRun 20000`]);
    assert.equal(LIN.whileStopping.named(unpacked), ` (it ran the program the AppImage had unpacked, ${APP}/AppRun)`);
  });

  it('Windows: reads nothing, launches the run\'s program as ever, and says nothing more of it', async () => {
    const { d, calls } = worldOf(new Error('never read'));
    assert.equal(await WIN.whileStopping.read({ d, run: {}, proc: { pid: 5 }, tree: [], step: STEP, check, demand }), undefined);
    await WIN.whileStopping.launch({ d, run: {}, unpacked: undefined, limitMs: 20_000 });
    assert.deepEqual(calls, ['launch 0 20000']);
    assert.equal(WIN.whileStopping.named(undefined), '');
  });
});

describe('the Windows steps are what the run always did', () => {
  it('takes the process the smoke started for the shell, a node.exe child of it for the supervisor, and ends that very process', () => {
    const tree = [{ pid: 5, ppid: 1, name: 'AIM.exe' }, { pid: 6, ppid: 5, name: 'node.exe' }, { pid: 7, ppid: 6, name: 'AIM.exe' }];
    assert.deepEqual(WIN.shellIn({ pid: 5 }, tree), { pid: 5 });
    assert.equal(WIN.supervisorOf({}, { pid: 5 }, tree).pid, 6);
    assert.equal(WIN.killTarget({ pid: 5 }, tree), 5);
    assert.deepEqual(tree.filter((p) => WIN.isServerNode(p)).map((p) => p.pid), [6]);
    assert.deepEqual(WIN.serversOf(tree).map((p) => p.pid), [6]);
    assert.equal(WIN.knowsApp({}), true);
    assert.equal(WIN.runtime({ pid: 5 }, {}), undefined);
  });

  it('knows the app\'s folder before it starts and learns nothing: the program is where the build put it', async () => {
    const run = { appDir: 'C:\\app', expect: { appDir: 'C:\\app' } };
    assert.deepEqual(await WIN.learn(run, { pid: 5 }, () => Promise.reject(new Error('never asked')), 'x64'), []);
    assert.deepEqual(run, { appDir: 'C:\\app', expect: { appDir: 'C:\\app' } });
  });

  it('reads what a process runs from its command line, and says what is left of a killed tree in its own sentence', () => {
    assert.deepEqual([...WIN.nodeSeen([], { processes: [{ pid: 6, commandLine: 'node.exe x' }] })], [[6, 'node.exe x']]);
    assert.equal(WIN.treeLeft({ left: [], tree: [], killGoneMs: 60_000 }), undefined);
    assert.match(WIN.treeLeft({ left: [{ pid: 6, name: 'node.exe' }], tree: [{}, {}], killGoneMs: 60_000 }), /^kill run: expected nothing of the app's 2 processes to run 60 s after the shell was killed, observed /);
  });

  it('allows no Chromium child of a killed shell to outlive the quit\'s answer: Windows ends them with the killed program', () => {
    const tree = [{ pid: 5, ppid: 1, name: 'AIM.exe' }, { pid: 6, ppid: 5, name: 'node.exe' }, { pid: 7, ppid: 5, name: 'AIM.exe' }];
    assert.deepEqual(WIN.chromiumOrphans({ left: tree.slice(1), tree, shellPid: 5 }), []);
  });

  it('allows no process of the server to outlive the quit\'s answer: `AIM.exe --quit` waits for every program of the install folder', () => {
    const tree = [{ pid: 5, ppid: 1, name: 'AIM.exe' }, { pid: 6, ppid: 5, name: 'node.exe' }, { pid: 7, ppid: 6, name: 'node.exe' }];
    assert.deepEqual(WIN.serverNodes({ left: tree.slice(1), node: undefined }), []);
    assert.deepEqual(WIN.serverNodes({ left: tree.slice(1), node: 'C:\\app\\node.exe' }), []);
  });

  it('says AIM.exe in its words and has nothing to add after a first start, a quit or the end of a run', async () => {
    assert.equal(WIN.words.shell, 'AIM.exe');
    assert.equal(await WIN.afterFirstStart({}), undefined);
    assert.equal(await WIN.afterQuit({}), undefined);
    assert.equal(await WIN.atEnd({}), undefined);
  });
});
