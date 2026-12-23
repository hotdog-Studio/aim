// The steps of the app smoke that differ by system (scripts/app-steps.mjs): which process is the shell and the supervisor, what is killed, what is a server, what is read of a process, and what ends a run.
// Pure: processes are records. The whole run on each system is in scripts/preflight-app.test.mjs and scripts/preflight-app-linux.test.mjs.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stepsOf } from './app-steps.mjs';

const WIN = stepsOf('win32');
const LIN = stepsOf('linux');

const APP = '/tmp/José Müller/tmp/appimage_extracted_x';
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

  it('learns the app\'s folder from the shell\'s own program once, and its Node and tools follow; a run that knows it is left alone', async () => {
    const run = { appDir: undefined, expect: { version: '1' } };
    await LIN.learn(run, RUNTIME, () => Promise.resolve([RUNTIME]), 'x64');
    assert.equal(LIN.knowsApp(run), false);
    await LIN.learn(run, RUNTIME, () => Promise.resolve(TREE), 'x64');
    assert.equal(LIN.knowsApp(run), true);
    assert.equal(run.appDir, APP);
    assert.equal(run.node, NODE);
    assert.equal(run.toolsDir, `${APP}/resources/aim/tools/linux-x64`);
    assert.deepEqual(run.expect, { version: '1', appDir: APP, toolsDir: run.toolsDir });
    await LIN.learn(run, RUNTIME, () => Promise.reject(new Error('not asked again')), 'x64');
    assert.equal(run.appDir, APP);
  });

  it('says what is left of a killed tree by name of program, the runtime among the things that must be gone, and nothing when nothing is', () => {
    assert.equal(LIN.treeLeft({ left: [], tree: TREE, killGoneMs: 30_000 }), undefined);
    assert.match(LIN.treeLeft({ left: [TREE[3]], tree: TREE, killGoneMs: 30_000 }), /^kill run: process 13 \(.*\/node\/bin\/node\) of the app is still running 30 s after the shell was killed: expected every process of the app gone, the AppImage runtime included$/);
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

  it('reads what a process runs from its command line, and says what is left of a killed tree in its own sentence', () => {
    assert.deepEqual([...WIN.nodeSeen([], { processes: [{ pid: 6, commandLine: 'node.exe x' }] })], [[6, 'node.exe x']]);
    assert.equal(WIN.treeLeft({ left: [], tree: [], killGoneMs: 60_000 }), undefined);
    assert.match(WIN.treeLeft({ left: [{ pid: 6, name: 'node.exe' }], tree: [{}, {}], killGoneMs: 60_000 }), /^kill run: expected nothing of the app's 2 processes to run 60 s after the shell was killed, observed /);
  });

  it('says AIM.exe in its words and has nothing to add after a first start, a quit or the end of a run', async () => {
    assert.equal(WIN.words.shell, 'AIM.exe');
    assert.equal(await WIN.afterFirstStart({}), undefined);
    assert.equal(await WIN.afterQuit({}), undefined);
    assert.equal(await WIN.atEnd({}), undefined);
  });
});
